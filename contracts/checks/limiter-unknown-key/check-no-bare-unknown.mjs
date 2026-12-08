// Structural guard for rate-limiter keys, built on the TypeScript AST (no text matching).
//
// Rules, over every non-test .ts/.tsx file in app/ and lib/:
//   R1  Outside lib/client-ip.ts nothing reads the client-address headers (x-forwarded-for,
//       x-fah-client-ip) or the FAH_CLIENT_IP_HEADER constant.
//   R2  Every key that reaches a limiter must come from rateLimitKeyOrUnknown(headers, scope),
//       directly, through a const, through a function that only returns such a key, or through a
//       template/concatenation that includes one. A fallback (`??`, `||`, ternary, another literal),
//       a header read, or rateLimitKeyFromHeaders/clientIpFromHeaders output fails.
//       Limiter sinks: consumeDurableRateLimit({key}), decideRateLimit({key}),
//       consumeRateLimit(deps, key, ...), getPriorAttempts(key), recordAttempt(key, ...), any
//       `rateLimitKey:` property of an object literal, and any function whose parameter feeds one
//       of those (found by fixed point, so wrappers are checked at their call sites).
//       Keys that are not client addresses (a signed-in uid, a process-wide constant) are listed
//       in NON_IP_KEYS by file and exact expression text.
//   R3  One request resolves its key once: a function that makes two helper-reaching calls would
//       emit the unknown-key warning twice.
//   R4  The helper still emits rate_limit_key_unknown, inside a try block so a failing logger
//       cannot fail the request.
// Usage: node/tsx check-no-bare-unknown.mjs [root]
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import ts from 'typescript';

const ROOT = resolve(process.argv[2] ?? process.cwd());
const SCAN_DIRS = ['app', 'lib'];
const HELPER_REL = join('lib', 'client-ip.ts');
const HELPER_NAME = 'rateLimitKeyOrUnknown';
const HEADER_CONST = 'FAH_CLIENT_IP_HEADER';
const BANNED_HEADERS = new Set(['x-forwarded-for', 'x-fah-client-ip']);
const WARN_EVENT = 'rate_limit_key_unknown';
const MAX_FIXPOINT_PASSES = 12;
const MAX_CONST_DEPTH = 20;

// Limiter keys that are not client addresses. Exact expression text, per file.
const NON_IP_KEYS = new Map([
  ['app/api/events/submit/route.ts', ['uid', '`event-submit:${uid}`']],
  ['app/api/admin/door/offline-batch/route.ts', ['`door-offline-batch:${uid}`']],
  ['app/api/admin/door/manifest/route.ts', ['bucket.key']],
  ['lib/checkin-unauth-audit.ts', ['CHECKIN_UNAUTH_AUDIT_GLOBAL_KEY']],
]);

function walk(dir, out) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const files = SCAN_DIRS.flatMap((dir) => walk(join(ROOT, dir), []));
const program = ts.createProgram(files, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  baseUrl: ROOT,
  paths: { '@/*': ['./*'] },
  allowImportingTsExtensions: true,
  resolveJsonModule: true,
  esModuleInterop: true,
  skipLibCheck: true,
  noEmit: true,
  types: [],
});
const checker = program.getTypeChecker();
const scanned = new Set(files.map((f) => resolve(f)));
const sources = program.getSourceFiles().filter((sf) => scanned.has(resolve(sf.fileName)));
const helperAbs = resolve(ROOT, HELPER_REL);

const rel = (sf) => relative(ROOT, sf.fileName).split(sep).join('/');
const where = (node) => {
  const sf = node.getSourceFile();
  return `${rel(sf)}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
};

const isFunctionLike = (n) =>
  ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)
  || ts.isMethodDeclaration(n);

function strip(expr) {
  let e = expr;
  while (
    ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)
    || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)
  ) e = e.expression;
  return e;
}

function symbolAt(node) {
  const sym = checker.getSymbolAtLocation(node);
  if (sym && sym.flags & ts.SymbolFlags.Alias) return checker.getAliasedSymbol(sym);
  return sym;
}

function calleeName(call) {
  const callee = strip(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

function signatureDeclaration(call) {
  return checker.getResolvedSignature(call)?.declaration;
}

function isHelperCall(call) {
  const callee = strip(call.expression);
  if (!ts.isIdentifier(callee) || callee.text !== HELPER_NAME) return false;
  const decl = symbolAt(callee)?.valueDeclaration;
  return Boolean(decl) && resolve(decl.getSourceFile().fileName) === helperAbs;
}

function returnExpressions(fn) {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out = [];
  const visit = (n) => {
    if (n !== fn && isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  visit(fn.body);
  return out;
}

const allFunctions = [];
for (const sf of sources) {
  const visit = (n) => {
    if (isFunctionLike(n) && n.body) allFunctions.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

const safeFns = new Set();

function isInert(expr) {
  const flags = checker.getTypeAtLocation(expr).flags;
  return Boolean(flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral));
}

function isSafeDecl(decl, depth) {
  return Boolean(decl) && ts.isVariableDeclaration(decl)
    && Boolean(decl.parent.flags & ts.NodeFlags.Const)
    && Boolean(decl.initializer) && depth < MAX_CONST_DEPTH
    && isSafe(decl.initializer, depth + 1);
}

function isSafePart(expr, depth) {
  return isSafe(expr, depth) || isInert(expr);
}

function isSafe(expression, depth = 0) {
  const e = strip(expression);
  if (ts.isCallExpression(e)) {
    return isHelperCall(e) || safeFns.has(signatureDeclaration(e));
  }
  if (ts.isIdentifier(e)) return isSafeDecl(symbolAt(e)?.valueDeclaration, depth);
  if (ts.isTemplateExpression(e)) {
    return e.templateSpans.some((s) => isSafe(s.expression, depth))
      && e.templateSpans.every((s) => isSafePart(s.expression, depth));
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (isSafe(e.left, depth) || isSafe(e.right, depth))
      && isSafePart(e.left, depth) && isSafePart(e.right, depth);
  }
  return false;
}

let grew = true;
while (grew) {
  grew = false;
  for (const fn of allFunctions) {
    if (safeFns.has(fn)) continue;
    const returns = returnExpressions(fn);
    if (returns.length > 0 && returns.every((r) => isSafe(r))) {
      safeFns.add(fn);
      grew = true;
    }
  }
}

const problems = [];
const keyParams = new Map();

function parameterOfDecl(decl) {
  if (!decl || !ts.isParameter(decl) || !isFunctionLike(decl.parent)) return null;
  return { fn: decl.parent, index: decl.parent.parameters.indexOf(decl) };
}

function parameterOf(expression) {
  const e = strip(expression);
  return ts.isIdentifier(e) ? parameterOfDecl(symbolAt(e)?.valueDeclaration) : null;
}

function isNonIpKey(node, text) {
  const allowed = NON_IP_KEYS.get(rel(node.getSourceFile()));
  return Boolean(allowed) && allowed.includes(text);
}

// Returns true when a new key-carrying parameter was discovered.
function checkKey(node, expression, shorthandDecl) {
  const text = expression.getText();
  if (isNonIpKey(node, text)) return false;
  if (shorthandDecl ? isSafeDecl(shorthandDecl, 0) : isSafe(expression)) return false;
  const stripped = strip(expression);
  if (ts.isPropertyAccessExpression(stripped) && stripped.name.text === 'rateLimitKey') return false;
  const param = shorthandDecl ? parameterOfDecl(shorthandDecl) : parameterOf(expression);
  if (param && param.index >= 0) {
    const known = keyParams.get(param.fn) ?? new Set();
    const isNew = !known.has(param.index);
    known.add(param.index);
    keyParams.set(param.fn, known);
    return isNew;
  }
  problems.push(
    `${where(node)}: limiter key is not derived from ${HELPER_NAME}(headers, scope): ${text}`,
  );
  return false;
}

function objectKeyProperty(obj, name) {
  return obj.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
    && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
}

function checkObjectKey(node, obj, name) {
  const prop = objectKeyProperty(obj, name);
  if (!prop) return false;
  if (ts.isShorthandPropertyAssignment(prop)) {
    const decl = checker.getShorthandAssignmentValueSymbol(prop)?.valueDeclaration;
    return checkKey(prop, prop.name, decl ?? undefined);
  }
  return checkKey(prop, prop.initializer);
}

function checkCall(call) {
  let changed = false;
  const name = calleeName(call);
  const args = call.arguments;
  if (name === 'consumeDurableRateLimit' || name === 'decideRateLimit') {
    const first = args[0] && strip(args[0]);
    if (first && ts.isObjectLiteralExpression(first)) changed ||= checkObjectKey(call, first, 'key');
    else problems.push(`${where(call)}: ${name} argument is not an object literal with a key`);
  } else if (name === 'consumeRateLimit' && args[1]) {
    changed ||= checkKey(call, args[1]);
  } else if ((name === 'getPriorAttempts' || name === 'recordAttempt') && args[0]) {
    changed ||= checkKey(call, args[0]);
  }
  const decl = signatureDeclaration(call);
  const indexes = decl && keyParams.get(decl);
  if (indexes) {
    for (const index of indexes) if (args[index]) changed ||= checkKey(call, args[index]);
  }
  return changed;
}

function scanSinks() {
  let changed = false;
  for (const sf of sources) {
    const visit = (n) => {
      if (ts.isCallExpression(n)) changed = checkCall(n) || changed;
      if (ts.isObjectLiteralExpression(n)) changed = checkObjectKey(n, n, 'rateLimitKey') || changed;
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return changed;
}

for (let pass = 0; pass < MAX_FIXPOINT_PASSES; pass += 1) {
  problems.length = 0;
  if (!scanSinks()) break;
}

// R1: direct client-address header reads outside the helper file.
for (const sf of sources) {
  if (resolve(sf.fileName) === helperAbs) continue;
  const visit = (n) => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
      && BANNED_HEADERS.has(n.text.toLowerCase())) {
      problems.push(`${where(n)}: direct client-address header read: ${n.getText()}`);
    }
    if (ts.isIdentifier(n) && n.text === HEADER_CONST && !ts.isImportSpecifier(n.parent)) {
      problems.push(`${where(n)}: direct client-address header read via ${HEADER_CONST}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// R3: one helper-reaching call per function, so the warning fires once per request.
for (const fn of allFunctions) {
  let count = 0;
  const visit = (n) => {
    if (n !== fn && isFunctionLike(n)) return;
    if (ts.isCallExpression(n) && (isHelperCall(n) || safeFns.has(signatureDeclaration(n)))) {
      count += 1;
    }
    ts.forEachChild(n, visit);
  };
  visit(fn.body);
  if (count > 1) problems.push(`${where(fn)}: resolves the limiter key ${count} times in one function`);
}

// R4: the helper logs, inside a try block.
const helperSource = sources.find((sf) => resolve(sf.fileName) === helperAbs);
if (!helperSource) {
  problems.push(`${HELPER_REL}: missing`);
} else {
  let warnsInTry = false;
  let warns = false;
  const visit = (n, inTry) => {
    if (ts.isStringLiteral(n) && n.text === WARN_EVENT) warns = true;
    if (ts.isCallExpression(n) && n.expression.getText() === 'console.warn' && inTry) warnsInTry = true;
    const nextInTry = ts.isTryStatement(n.parent ?? n) && n.parent.tryBlock === n ? true : inTry;
    ts.forEachChild(n, (child) => visit(child, nextInTry));
  };
  visit(helperSource, false);
  if (!warns) problems.push(`${HELPER_REL}: ${HELPER_NAME} no longer logs ${WARN_EVENT}`);
  if (!warnsInTry) problems.push(`${HELPER_REL}: the console.warn is not inside a try block`);
}

if (problems.length > 0) {
  console.error([...new Set(problems)].join('\n'));
  process.exit(1);
}
console.log('limiter-unknown-key: every limiter key derives from rateLimitKeyOrUnknown');
