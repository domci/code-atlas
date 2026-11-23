import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("export keeps the hit line of an imported finding, not the start of its symbol", async () => {
  const root = mkdtempSync(join(tmpdir(), "atlas-cli-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".gitnexus"), { recursive: true });
    const env = { ...process.env, XDG_CACHE_HOME: join(root, "cache") };
    process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME;
    const { open, writeScan } = await import("../src/store");
    const db = open(repo);
    const sym = { id: "F:a", kind: "Function", name: "build", file: "src/a.ts", start: 10, end: 90, exported: false,
      community: null, communityLabel: null, lines: 81, churn: 0, test: false };
    writeScan(db, [sym], [], [], [], new Map());
    db.exec(`INSERT INTO findings (source, kind, score, title, file, line, ids, detail) VALUES ('sarif', 'security', 50, 'x', 'src/a.ts', 42, '["F:a"]', '{}');`);
    db.close();
    const cli = join(import.meta.dir, "../src/cli.ts");
    await Bun.$`bun ${cli} export ${join(root, "out")} --repo ${repo}`.env(env).quiet();
    const csv = await Bun.file(join(root, "out", "findings.csv")).text();
    expect(csv.split("\n")[1]).toContain("src/a.ts,42,build,sarif");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
