import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { importReport } from "../src/imports";

function db() {
  const d = new Database(":memory:");
  d.exec(`
    CREATE TABLE symbols (id TEXT, file TEXT, start_line INT, end_line INT, lines INT);
    CREATE TABLE findings (id INTEGER PRIMARY KEY, source TEXT, kind TEXT, score INT, title TEXT, file TEXT, line INT, ids TEXT, detail TEXT);
    INSERT INTO symbols VALUES ('Class:a.ts:A', 'src/a.ts', 1, 50, 50), ('Method:a.ts:A.run', 'src/a.ts', 10, 20, 11);
  `);
  return d;
}
const rows = (d: Database) => d.query<{ source: string; kind: string; score: number; file: string; ids: string }, []>(
  "SELECT source, kind, score, file, ids FROM findings ORDER BY id").all();

test("SARIF results become security findings on the smallest enclosing symbol", () => {
  const d = db();
  const sarif = { runs: [{ tool: { driver: { name: "opengrep", rules: [
    { id: "x.rules.javascript.lang.security.sqli", defaultConfiguration: { level: "error" }, properties: { tags: ["security"] } },
  ] } }, results: [{
    ruleId: "x.rules.javascript.lang.security.sqli", message: { text: "SQL built from input" },
    locations: [{ physicalLocation: { artifactLocation: { uri: "/repo/src/a.ts" }, region: { startLine: 12 } } }],
  }] }] };
  importReport(d, "/repo", "sarif", sarif);
  expect(rows(d)).toEqual([{ source: "sarif", kind: "security", score: 85, file: "src/a.ts", ids: '["Method:a.ts:A.run"]' }]);
});

test("knip paths are prefixed with --base, and a re-import replaces the old one", () => {
  const d = db();
  const knip = { issues: [{ file: "src/a.ts", exports: [{ name: "A", line: 1 }], files: [] }] };
  importReport(d, "/repo", "knip", knip);
  importReport(d, "/repo", "knip", knip, "apps/x");
  importReport(d, "/repo", "knip", knip, "apps/x");
  expect(rows(d).map((r) => [r.source, r.kind, r.file])).toEqual([
    ["knip:", "knip-exports", "src/a.ts"],
    ["knip:apps/x", "knip-exports", "apps/x/src/a.ts"],
  ]);
});

const sarifOf = (hits: { rule: string; uri: string; line: number; snippet?: string }[]) => ({ runs: [{ tool: { driver: { name: "opengrep", rules: [] } },
  results: hits.map((h) => ({ ruleId: `r.javascript.lang.security.${h.rule}`, message: { text: h.rule },
    locations: [{ physicalLocation: { artifactLocation: { uri: h.uri }, region: { startLine: h.line, snippet: { text: h.snippet ?? "" } } } }] })) }] });

test("several hits of one rule on one line are one finding", () => {
  const d = db();
  const out = importReport(d, "/repo", "sarif", sarifOf([1, 2, 3].map(() => ({ rule: "html-in-template-string", uri: "src/a.ts", line: 12 }))));
  expect([out.imported, rows(d).length]).toEqual([1, 1]);
});

test("security hits in test files are skipped, except committed secrets", () => {
  const d = db();
  importReport(d, "/repo", "sarif", sarifOf([
    { rule: "audit.unsafe-dynamic-method", uri: "src/a.test.ts", line: 3 },
    { rule: "secrets.detected-jwt-token", uri: "src/a.test.ts", line: 4 },
  ]));
  expect(rows(d).map((r) => r.file)).toEqual(["src/a.test.ts"]);
  expect(d.query<{ title: string }, []>("SELECT title FROM findings").get()!.title).toContain("detected-jwt-token");
});

test("an HTML template or RegExp whose every interpolation is escaped is skipped; one raw value keeps it", () => {
  const d = db();
  const out = importReport(d, "/repo", "sarif", sarifOf([
    { rule: "html-in-template-string", uri: "src/a.ts", line: 1, snippet: "`<p>${esc(name)}</p><b>${ok ? esc(a) : \"\"}</b>`" },
    { rule: "audit.detect-non-literal-regexp", uri: "src/a.ts", line: 2, snippet: "new RegExp(`^${escapeRegExp(word)}$`)" },
    { rule: "html-in-template-string", uri: "src/a.ts", line: 3, snippet: "`<p>${esc(name)}</p><b>${title}</b>`" },
  ]));
  expect(rows(d).length).toBe(1);
  expect(out.skipped).toEqual({ "every interpolation escaped": 2 });
});

test("a dynamic method call through a well-known symbol is skipped", () => {
  const d = db();
  importReport(d, "/repo", "sarif", sarifOf([
    { rule: "audit.unsafe-dynamic-method", uri: "src/a.ts", line: 1, snippet: "const it = lines[Symbol.asyncIterator]();" },
    { rule: "audit.unsafe-dynamic-method", uri: "src/a.ts", line: 2, snippet: "HANDLERS[kind](payload)" },
  ]));
  expect(rows(d).length).toBe(1);
});
