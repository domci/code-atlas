import ts from "typescript";

export type Fingerprint = {
  /** Same tokens, own name ignored: a plain copy. */
  exact: string;
  /** Names and literals blanked: a copy with renamed parts. */
  shape: string;
  /** MinHash of 5-token shingles over the shape: an edited copy. */
  minhash: Uint32Array;
  tokens: number;
  /** No return, arrow, branch, loop, await or throw: a data table or type, not logic. */
  data: boolean;
  /** if/for/while/case/catch/?/&&/||/?? count, a cheap complexity number. */
  branches: number;
  /** Body is one forwarded call, e.g. `const f = (a) => g(a)`. */
  wrapper: boolean;
};

const K = ts.SyntaxKind;

/**
 * Parses by the file's extension: a `.ts` file read as TSX turns a generic arrow `<T>(x) => …` into JSX,
 * and everything after it into text. Files without a TS/JS extension (Astro, Vue, MDX) are read as TSX.
 */
function parse(code: string, file = "x.tsx", parents = false): ts.SourceFile {
  const ext = file.match(/\.([cm]?[jt]sx?)$/)?.[1] ?? "tsx";
  const kind = ext.endsWith("tsx") ? ts.ScriptKind.TSX : ext.endsWith("jsx") ? ts.ScriptKind.JSX
    : ext.endsWith("ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(file, code, ts.ScriptTarget.Latest, parents, kind);
}
const LITERALS = new Set([
  K.StringLiteral, K.NumericLiteral, K.BigIntLiteral, K.NoSubstitutionTemplateLiteral,
  K.TemplateHead, K.TemplateMiddle, K.TemplateTail, K.RegularExpressionLiteral, K.JsxText,
]);
const BRANCHES = new Set([
  K.IfKeyword, K.ForKeyword, K.WhileKeyword, K.CaseKeyword, K.CatchKeyword,
  K.QuestionToken, K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken,
]);
const LOGIC = new Set(["return", "=>", "if", "for", "while", "switch", "await", "throw", "yield", "?"]);
const MINHASH_SIZE = 64;
const SHINGLE = 5;
const hash32 = (s: string) => Number(Bun.hash.xxHash32(s));

/** Mixes a shingle hash with seed i into a new 32-bit hash (murmur3 finalizer). */
function mix(h: number, i: number): number {
  let x = (h ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

// ponytail: token scan without a parse, so regex/template edge cases can mis-tokenise.
// Copies mis-tokenise the same way, so duplicate checks still hold. Use the full AST if that changes.
export function fingerprint(code: string, ownName: string, file?: string): Fingerprint {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.JSX, code);
  const raw: string[] = [];
  const shape: string[] = [];
  let branches = 0;
  for (let k = scanner.scan(); k !== K.EndOfFileToken; k = scanner.scan()) {
    const text = scanner.getTokenText();
    const isName = k === K.Identifier || k === K.PrivateIdentifier;
    raw.push(isName && text === ownName ? "SELF" : text);
    shape.push(isName ? "I" : LITERALS.has(k) ? "L" : text);
    if (BRANCHES.has(k)) branches++;
  }

  const minhash = new Uint32Array(MINHASH_SIZE).fill(0xffffffff);
  for (let i = 0; i + SHINGLE <= shape.length; i++) {
    const h = hash32(shape.slice(i, i + SHINGLE).join(" "));
    for (let j = 0; j < MINHASH_SIZE; j++) {
      const m = mix(h, j);
      if (m < minhash[j]!) minhash[j] = m;
    }
  }

  return {
    exact: Bun.hash(raw.join(" ")).toString(16),
    shape: Bun.hash(shape.join(" ")).toString(16),
    minhash,
    tokens: raw.length,
    data: !shape.some((t) => LOGIC.has(t)),
    branches,
    wrapper: isWrapper(code, file),
  };
}

export function jaccard(a: Uint32Array, b: Uint32Array): number {
  let same = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) same++;
  return same / a.length;
}

/** LSH buckets: 16 bands of 4 rows. Two bodies share a bucket when they are likely similar. */
export function bands(m: Uint32Array): string[] {
  const out: string[] = [];
  for (let b = 0; b < 16; b++) out.push(`${b}:${m.slice(b * 4, b * 4 + 4).join(",")}`);
  return out;
}

/**
 * True when the declaration is itself a function whose body only forwards its own parameters to one call.
 * Values built by a call (`z.object(…)`, `cache(…)`) or holding functions (`{ a: (x) => f(x) }`) are not wrappers.
 */
export function isWrapper(code: string, file?: string): boolean {
  const sf = parse(code, file);
  const fn = ownFunction(sf.statements[0]);
  if (!fn?.body || fn.parameters.length === 0) return false;
  // A type guard (`x is T`) narrows types for its callers; it is not a plain forward.
  if (fn.type && ts.isTypePredicateNode(fn.type)) return false;
  let expr: ts.Expression | undefined;
  if (ts.isBlock(fn.body)) {
    const [only] = fn.body.statements;
    if (fn.body.statements.length !== 1 || !only) return false;
    if (ts.isReturnStatement(only)) expr = only.expression;
    else if (ts.isExpressionStatement(only)) expr = only.expression;
  } else expr = fn.body;
  if (expr && ts.isAwaitExpression(expr)) expr = expr.expression;
  if (!expr || !ts.isCallExpression(expr) || !isNamePath(expr.expression)) return false;
  // `TABLE.get(k)`, `SET.has(k)`, `RE.test(s)`: a named lookup that hides its table, not a pass-through.
  if (ts.isPropertyAccessExpression(expr.expression) && LOOKUPS.has(expr.expression.name.text)) return false;
  const params = fn.parameters.map((p) => p.name.getText(sf));
  const args = expr.arguments.map((a) => a.getText(sf));
  return args.length === params.length && args.every((a, i) => a === params[i]);
}

/** The function a declaration is: `function f`, `const f = () => …`. Not a function nested inside a value. */
function ownFunction(st: ts.Statement | undefined): ts.FunctionLikeDeclaration | undefined {
  if (st && ts.isFunctionDeclaration(st)) return st;
  if (!st || !ts.isVariableStatement(st)) return undefined;
  let e = st.declarationList.declarations[0]?.initializer;
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))) e = e.expression;
  return e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) ? e : undefined;
}

/**
 * Checks for code used without its name appearing: the file's default export (imported under any name)
 * and declarations inside `declare global` / `declare module` (interface merging: Window, Locals, ProvidedContext).
 */
export function implicitUses(code: string, file?: string): (name: string, line: number) => boolean {
  const def = new Set<string>();
  for (const m of code.matchAll(/export\s+default\s+(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?\s*|class\s+)?([A-Za-z_$][\w$]*)|export\s*\{[^}]*?\b([\w$]+)\s+as\s+default\b/g)) {
    def.add(m[1] ?? m[2]!);
  }
  const ambient: [number, number][] = [];
  if (/declare\s+(global|module|namespace)\b/.test(code)) {
    const sf = parse(code, file, true);
    const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const visit = (n: ts.Node) => {
      if (ts.isModuleDeclaration(n) && n.modifiers?.some((m) => m.kind === K.DeclareKeyword)) ambient.push([line(n.getStart(sf)), line(n.end)]);
      else ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return (name, at) => def.has(name) || ambient.some(([a, b]) => at > a && at <= b);
}

/** Adds how often each identifier appears in `code` (comments, strings and JSX text excluded) to `into`. */
export function countIdentifiers(code: string, into: Map<string, number>, file?: string) {
  const sf = parse(code, file);
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) into.set(n.text, (into.get(n.text) ?? 0) + 1);
    else ts.forEachChild(n, visit);
  };
  visit(sf);
}

/** Every name the file declares (functions, classes, variables, parameters), at any depth. Imports are not declarations. */
export function declaredNames(code: string, file?: string): Set<string> {
  const sf = parse(code, file);
  const out = new Set<string>();
  const visit = (n: ts.Node) => {
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isVariableDeclaration(n) || ts.isParameter(n)
      || ts.isBindingElement(n) || ts.isFunctionExpression(n)) && n.name && ts.isIdentifier(n.name)) out.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Names called as plain functions (`f(…)`, not `a.f(…)`) that `declared` does not hold: imported or global functions. */
export function externalCalls(code: string, declared: Set<string>, file?: string): string[] {
  const sf = parse(code, file);
  const out = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && !declared.has(n.expression.text)) out.add(n.expression.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...out];
}

/** `import { a as b }`: local name b to imported name a, so one symbol under two aliases is one callee. */
export function importAliases(code: string, file?: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const st of parse(code, file).statements) {
    const named = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined;
    if (named && ts.isNamedImports(named)) for (const e of named.elements) if (e.propertyName) out.set(e.name.text, e.propertyName.text);
  }
  return out;
}

const LOOKUPS = new Set(["get", "has", "test", "exec", "includes", "match"]);

/** `foo` or `a.b.c`: a plain name, not a call on a literal, a `new` object or another call. */
function isNamePath(e: ts.Expression): boolean {
  if (ts.isIdentifier(e)) return true;
  return ts.isPropertyAccessExpression(e) && isNamePath(e.expression);
}
