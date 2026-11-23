import type { Database } from "bun:sqlite";
import { join, relative } from "node:path";
import ts from "typescript";
import { testFile } from "./analyze";

type Hit = { kind: string; score: number; title: string; file: string; line: number | null; detail: unknown };

const SARIF_SCORE: Record<string, number> = { error: 85, warning: 65, note: 35, none: 20 };
const KNIP_SCORE: Record<string, number> = { files: 60, dependencies: 50, devDependencies: 40, unlisted: 50, unresolved: 50, exports: 40, types: 30, nsExports: 30, nsTypes: 25, enumMembers: 25, duplicates: 35, cycles: 45 };

type SarifRule = { id?: string; defaultConfiguration?: { level?: string }; properties?: { tags?: string[] } };
type Sarif = { runs?: { tool?: { driver?: { name?: string; rules?: SarifRule[] } }; results?: {
  ruleId?: string; level?: string; message?: { text?: string };
  locations?: { physicalLocation?: { artifactLocation?: { uri?: string }; region?: { startLine?: number; snippet?: { text?: string } } } }[];
}[] }[] };
type Knip = { issues?: ({ file: string } & Record<string, unknown>)[] };

/**
 * Replaces earlier findings of the same source with this report.
 * `base` is the folder the tool ran in, relative to the repo, for tools that print paths relative to it.
 */
export function importReport(db: Database, repo: string, kind: "sarif" | "knip", report: unknown, base = "") {
  const skipped: Record<string, number> = {};
  const hits = kind === "sarif" ? fromSarif(report as Sarif, repo, skipped) : fromKnip(report as Knip, base);
  const source = kind === "sarif" ? "sarif" : `knip:${base}`;
  const owner = db.prepare<{ id: string }, [string, number, number]>(
    "SELECT id FROM symbols WHERE file = ? AND start_line <= ? AND end_line >= ? ORDER BY lines LIMIT 1",
  );
  const insert = db.prepare("INSERT INTO findings (source, kind, score, title, file, line, ids, detail) VALUES (?,?,?,?,?,?,?,?)");
  db.transaction(() => {
    db.prepare("DELETE FROM findings WHERE source = ?").run(source);
    for (const h of hits) {
      const sym = h.line ? owner.get(h.file, h.line, h.line) : null;
      insert.run(source, h.kind, h.score, h.title, h.file, h.line, JSON.stringify(sym ? [sym.id] : []), JSON.stringify(h.detail));
    }
  })();
  return { source, imported: hits.length, skipped };
}

function fromSarif(r: Sarif, repo: string, skipped: Record<string, number>): Hit[] {
  const seen = new Set<string>();
  const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; return []; };
  return (r.runs ?? []).flatMap((run) => {
    // Opengrep and Semgrep put level and tags on the rule, not on each result.
    const rules = new Map((run.tool?.driver?.rules ?? []).map((x) => [x.id, x]));
    return (run.results ?? []).flatMap((x): Hit[] => {
      const rule = rules.get(x.ruleId);
      const tags = rule?.properties?.tags ?? [];
      const level = x.level ?? rule?.defaultConfiguration?.level ?? "warning";
      const loc = x.locations?.[0]?.physicalLocation;
      const uri = (loc?.artifactLocation?.uri ?? "").replace(/^file:\/\//, "");
      const file = uri.startsWith("/") ? relative(repo, uri) : uri;
      // Rule ids from a local rules folder carry the folder path; keep the part from the language on.
      const ruleId = (x.ruleId ?? "rule").replace(/^.*?\.(?=(javascript|typescript|generic|json|html|yaml|dockerfile|bash)\.)/, "");
      const low = tags.some((t) => /low confidence/i.test(t));
      const line = loc?.region?.startLine ?? null;
      // One template with several interpolations is reported once per interpolation: one finding is enough.
      const key = `${ruleId}|${file}|${line}`;
      if (seen.has(key)) return skip("same rule, file and line");
      seen.add(key);
      // Tests feed fixtures, not user input; a secret committed in a test is still a secret.
      if (testFile(file) && !ruleId.includes(".secrets.")) return skip("test file");
      const reason = provenSafe(ruleId, loc?.region?.snippet?.text ?? "");
      if (reason) return skip(reason);
      return [{
        kind: tags.includes("security") || ruleId.includes(".security.") ? "security" : "lint",
        score: Math.round((SARIF_SCORE[level] ?? 50) * (low ? 0.6 : 1) * (testFile(file) ? 0.3 : 1)),
        title: `${ruleId}: ${(x.message?.text ?? "").split("\n")[0]}`,
        file,
        line,
        detail: { tool: run.tool?.driver?.name, ruleId, level, tags, message: x.message?.text },
      }];
    });
  });
}

/** An escape helper by name: esc, escapeHtml, xmlEscape, escapeRegExp, RegExp.escape, sanitizeUrl, encodeURIComponent. */
const ESCAPE = /^(esc|escape\w*|\w+Escape\w*|sanitize\w*|encodeURI(Component)?)$/i;
/** Rules about text put into HTML or a RegExp unescaped; a hit whose every interpolation is escaped is answered. */
const INJECTION_RULES = /\.(html-in-template-string|raw-html-join|detect-non-literal-regexp)$/;

/**
 * Why the matched code is safe, or null. Only what the snippet itself proves counts: every `${…}` of an
 * injection rule is an escape call, a literal or a choice between those; a dynamic method call through a
 * well-known symbol (`x[Symbol.asyncIterator]()`) is static.
 */
export function provenSafe(ruleId: string, snippet: string): string | null {
  if (!snippet) return null;
  const sf = ts.createSourceFile("x.tsx", snippet, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const all = (pick: (n: ts.Node) => boolean) => {
    const out: ts.Node[] = [];
    const visit = (n: ts.Node) => { if (pick(n)) out.push(n); ts.forEachChild(n, visit); };
    visit(sf);
    return out;
  };
  if (INJECTION_RULES.test(ruleId)) {
    const spans = all(ts.isTemplateSpan).map((s) => (s as ts.TemplateSpan).expression);
    return spans.length > 0 && spans.every(escaped) ? "every interpolation escaped" : null;
  }
  if (ruleId.endsWith(".unsafe-dynamic-method")) {
    const keys = all(ts.isElementAccessExpression).map((e) => (e as ts.ElementAccessExpression).argumentExpression);
    const symbol = (k: ts.Expression) => ts.isPropertyAccessExpression(k) && ts.isIdentifier(k.expression) && k.expression.text === "Symbol";
    return keys.length > 0 && keys.every(symbol) ? "well-known symbol key" : null;
  }
  return null;
}

function escaped(e: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(e)) return escaped(e.expression);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isNumericLiteral(e)) return true;
  if (ts.isConditionalExpression(e)) return escaped(e.whenTrue) && escaped(e.whenFalse);
  if (!ts.isCallExpression(e)) return false;
  const callee = e.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  return ESCAPE.test(name);
}

function fromKnip(r: Knip, base: string): Hit[] {
  return (r.issues ?? []).flatMap((row) => Object.entries(row).flatMap(([type, items]) => {
    if (!Array.isArray(items) || !(type in KNIP_SCORE)) return [];
    return (items.flat() as { name?: string; line?: number }[]).map((it) => ({
      kind: `knip-${type}`,
      score: KNIP_SCORE[type]!,
      title: type === "files" ? `Unused file ${row.file}` : `Unused ${type}: ${it.name ?? "?"}`,
      file: join(base, row.file),
      line: it.line ?? null,
      detail: { type, ...it },
    }));
  }));
}
