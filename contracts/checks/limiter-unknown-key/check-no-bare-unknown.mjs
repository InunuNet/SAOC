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
//       Sinks are recognised by the declaration the call resolves to (type checker), so an alias
//       (`const limit = consumeRateLimit`) or a destructured import hits the same rule.
//       A key read from a property (`bucket.key`, `x.rateLimitKey`) is traced to every place that
//       writes that property in the program (object literals that are contextually typed or
//       assignable to the declaring type, `a.p = v`, spreads resolved to their literal); each
//       written value must itself be an accepted key. A property with no writer FAILS, except the
//       one named in ZERO_WRITER_EXEMPTIONS. A key read off a cast of untyped data
//       (`await req.json() as { key: string }`) FAILS. A sink's object argument must carry the key
//       in the literal or in a spread that resolves to a literal.
//       A key that is not a client address must trace to the verified session uid (a
//       verifyIdToken / verifySessionCookie / getAdminSession result) or be the one declared
//       process-wide constant. An origin the checker cannot resolve FAILS.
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

const SINK_NAMES = new Set([
  'consumeDurableRateLimit', 'decideRateLimit', 'consumeRateLimit', 'getPriorAttempts', 'recordAttempt',
]);
const VERIFIER_METHODS = new Set(['verifyIdToken', 'verifySessionCookie']);
const SESSION_FN = { name: 'getAdminSession', file: 'lib/admin-auth.ts' };
// Process-wide limiter keys (no client address involved), matched by declaration.
const PROCESS_WIDE_KEYS = [{ file: 'lib/checkin-unauth-audit.ts', name: 'CHECKIN_UNAUTH_AUDIT_GLOBAL_KEY' }];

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
let paramChanged = false;

const posix = (file) => file.split(sep).join('/');
const inRoot = (sf) => {
  const file = resolve(sf.fileName);
  return file.startsWith(ROOT + sep) && !file.split(sep).includes('node_modules');
};
const relFile = (decl) => posix(relative(ROOT, resolve(decl.getSourceFile().fileName)));

function declName(decl) {
  if (!decl) return null;
  if (decl.name && ts.isIdentifier(decl.name)) return decl.name.text;
  const parent = decl.parent;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)
    || ts.isPropertyDeclaration(parent)) && ts.isIdentifier(parent.name)) return parent.name.text;
  return null;
}

// The sink a call reaches: by resolved declaration first (covers aliases and destructured
// imports), then by the callee's own name when the checker cannot resolve it.
function sinkName(call) {
  const decl = signatureDeclaration(call);
  const byDecl = declName(decl);
  if (byDecl && SINK_NAMES.has(byDecl) && inRoot(decl.getSourceFile())) return byDecl;
  const byText = calleeName(call);
  return byText && SINK_NAMES.has(byText) ? byText : null;
}

function parameterOfDecl(decl) {
  if (!decl || !ts.isParameter(decl) || !isFunctionLike(decl.parent)) return null;
  return { fn: decl.parent, index: decl.parent.parameters.indexOf(decl) };
}

function registerParam(param) {
  const known = keyParams.get(param.fn) ?? new Set();
  if (!known.has(param.index)) paramChanged = true;
  known.add(param.index);
  keyParams.set(param.fn, known);
}

function nameText(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode) && ts.isStringLiteral(nameNode.expression)) {
    return nameNode.expression.text;
  }
  return null;
}

const overlaps = (a, b) => Boolean(a && b) && a.some((d) => b.includes(d));

// Tests never run in production, so a literal key a test passes is not a production writer.
const programFiles = program.getSourceFiles()
  .filter((sf) => !sf.isDeclarationFile && inRoot(sf) && !/\.test\.tsx?$/.test(sf.fileName));

// Every assignment `name = value` to the variable (the checker symbol, not the name).
function assignmentsTo(sym, sf) {
  const out = [];
  const visit = (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(n.left) && symbolAt(n.left) === sym) out.push(n.right);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const writerCache = new Map();

// The object literal an expression stands for: itself, or the initializer of a const it names.
function resolveObjectLiteral(expression, depth) {
  const e = strip(expression);
  if (ts.isObjectLiteralExpression(e)) return e;
  if (ts.isIdentifier(e) && depth < MAX_CONST_DEPTH) {
    const decl = symbolAt(e)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const)
      && decl.initializer) return resolveObjectLiteral(decl.initializer, depth + 1);
  }
  return null;
}

// The values that can be the effective `name` of an object literal, last writer first: a direct
// member overrides every spread before it. A spread that cannot be resolved to a literal sets
// `unresolved`, because the key could hide in it.
function memberValues(obj, name, depth = 0) {
  const result = { values: [], unresolved: false };
  for (let i = obj.properties.length - 1; i >= 0; i -= 1) {
    const member = obj.properties[i];
    if (ts.isSpreadAssignment(member)) {
      const source = depth < MAX_CONST_DEPTH ? resolveObjectLiteral(member.expression, depth) : null;
      if (!source) {
        result.unresolved = true;
        continue;
      }
      const inner = memberValues(source, name, depth + 1);
      result.values.push(...inner.values);
      result.unresolved = result.unresolved || inner.unresolved;
      if (inner.values.length > 0 && !inner.unresolved) break;
    } else if (member.name && nameText(member.name) === name) {
      if (ts.isPropertyAssignment(member)) result.values.push(member.initializer);
      else if (ts.isShorthandPropertyAssignment(member)) result.values.push(member.name);
      else result.unresolved = true;
      break;
    }
  }
  return result;
}

// Every value written to a property: object-literal members (contextually typed, or assignable
// to the declaring type wherever the literal came from), `a.p = v`, class initialisers.
// `unresolved` is set when a spread or a method could hide a value from the trace.
function writersOf(sym) {
  if (writerCache.has(sym)) return writerCache.get(sym);
  const entry = { values: [], unresolved: false };
  writerCache.set(sym, entry);
  const name = sym.name;
  const signature = (sym.declarations ?? []).find((d) => ts.isPropertySignature(d));
  const ownerType = signature ? checker.getTypeAtLocation(signature.parent) : null;
  for (const decl of sym.declarations ?? []) {
    if (ts.isPropertyDeclaration(decl) && decl.initializer) entry.values.push(decl.initializer);
    if (ts.isPropertyAssignment(decl)) entry.values.push(decl.initializer);
    if (ts.isShorthandPropertyAssignment(decl)) entry.values.push(decl.name);
    if (ts.isParameter(decl) || ts.isMethodDeclaration(decl) || ts.isGetAccessor(decl)) {
      entry.unresolved = true;
    }
  }
  const flowsInto = (literal) => {
    const ctx = checker.getContextualType(literal);
    const prop = ctx && checker.getPropertyOfType(ctx, name);
    if (prop && overlaps(prop.declarations, sym.declarations)) return true;
    if (!ownerType) return false;
    const type = checker.getTypeAtLocation(literal);
    return Boolean(checker.getPropertyOfType(type, name)) && checker.isTypeAssignableTo(type, ownerType);
  };
  for (const sf of programFiles) {
    const visit = (n) => {
      if (ts.isObjectLiteralExpression(n) && flowsInto(n)) {
        const found = memberValues(n, name);
        entry.values.push(...found.values);
        entry.unresolved = entry.unresolved || found.unresolved;
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = n.left;
        const leftName = ts.isPropertyAccessExpression(left) ? left.name
          : ts.isElementAccessExpression(left) ? left.argumentExpression : null;
        if (leftName && overlaps(checker.getSymbolAtLocation(leftName)?.declarations, sym.declarations)) {
          entry.values.push(n.right);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return entry;
}

// A property no production code ever writes passes only where it is named here: its handler has no
// caller, so no key can reach the sink, and the first writer that appears is checked like any other.
const ZERO_WRITER_EXEMPTIONS = [
  { file: 'lib/supporter-registration-handler.ts', name: 'rateLimitKey' },
];

function exemptWithoutWriters(sym) {
  return (sym.declarations ?? []).every((d) => ts.isPropertySignature(d)
    && ZERO_WRITER_EXEMPTIONS.some((x) => x.file === relFile(d) && x.name === sym.name));
}

function acceptableProperty(sym, depth) {
  const decls = sym?.declarations ?? [];
  if (decls.length === 0 || !decls.every((d) => inRoot(d.getSourceFile()))) return false;
  const { values, unresolved } = writersOf(sym);
  if (unresolved) return false;
  if (values.length === 0) return exemptWithoutWriters(sym);
  return values.every((v) => acceptable(v, depth + 1));
}

// True when the object an expression names comes from a cast of data the checker cannot see into
// (`await req.json() as { key: string }`): the cast type then proves nothing about the value.
function castOfOpaqueData(expression, depth = 0) {
  if (depth > MAX_CONST_DEPTH) return true;
  let e = expression;
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  if (ts.isAwaitExpression(e)) return castOfOpaqueData(e.expression, depth + 1);
  if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) {
    const inner = strip(e.expression);
    if (ts.isObjectLiteralExpression(inner)) return false;
    const flags = checker.getTypeAtLocation(inner).flags;
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
    return castOfOpaqueData(e.expression, depth + 1);
  }
  if (ts.isIdentifier(e)) {
    const sym = symbolAt(e);
    const decl = sym?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl)) return false;
    const defs = [...(decl.initializer ? [decl.initializer] : []), ...assignmentsTo(sym, decl.getSourceFile())];
    return defs.some((d) => castOfOpaqueData(d, depth + 1));
  }
  return false;
}

function isVerifierCall(call) {
  const decl = signatureDeclaration(call);
  const name = declName(decl);
  if (!name) return false;
  const file = posix(resolve(decl.getSourceFile().fileName));
  if (name === SESSION_FN.name) return file.endsWith(`/${SESSION_FN.file}`);
  return VERIFIER_METHODS.has(name) && file.includes('/firebase-admin/');
}

// An expression that is the verified token or session: a verifier call, a variable defined only
// by one, or its `.decodedToken`.
function verifiedClaims(expression, depth = 0) {
  if (depth > MAX_CONST_DEPTH) return false;
  let e = strip(expression);
  if (ts.isAwaitExpression(e)) e = strip(e.expression);
  if (ts.isCallExpression(e)) return isVerifierCall(e);
  if (ts.isPropertyAccessExpression(e) && e.name.text === 'decodedToken') {
    return verifiedClaims(e.expression, depth + 1);
  }
  if (ts.isIdentifier(e)) {
    const sym = symbolAt(e);
    const decl = sym?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl)) return false;
    const defs = [...(decl.initializer ? [decl.initializer] : []), ...assignmentsTo(sym, decl.getSourceFile())];
    return defs.length > 0 && defs.every((d) => verifiedClaims(d, depth + 1));
  }
  return false;
}

function acceptableDecl(decl, depth) {
  if (!decl || depth > MAX_CONST_DEPTH) return false;
  const param = parameterOfDecl(decl);
  if (param) {
    registerParam(param);
    return true;
  }
  if (ts.isBindingElement(decl)) {
    const variable = decl.parent.parent;
    if (!ts.isObjectBindingPattern(decl.parent) || !ts.isVariableDeclaration(variable)
      || !variable.initializer) return false;
    const propName = nameText(decl.propertyName ?? decl.name);
    if (propName === 'uid' && verifiedClaims(variable.initializer)) return true;
    if (castOfOpaqueData(variable.initializer)) return false;
    const type = checker.getTypeAtLocation(variable.initializer);
    return propName !== null && acceptableProperty(checker.getPropertyOfType(type, propName), depth);
  }
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return false;
  const file = relFile(decl);
  if (PROCESS_WIDE_KEYS.some((k) => k.file === file && k.name === decl.name.text)) {
    return Boolean(decl.parent.flags & ts.NodeFlags.Const) && Boolean(decl.initializer)
      && ts.isStringLiteral(strip(decl.initializer));
  }
  const sym = checker.getSymbolAtLocation(decl.name);
  const defs = [...(decl.initializer ? [decl.initializer] : []),
    ...(sym ? assignmentsTo(sym, decl.getSourceFile()) : [])];
  return defs.length > 0 && defs.every((d) => acceptable(d, depth + 1));
}

// A limiter key is accepted when it derives from rateLimitKeyOrUnknown, from the verified session
// uid, or from the declared process-wide constant, through variables, templates and properties.
function acceptable(expression, depth = 0) {
  if (depth > MAX_CONST_DEPTH) return false;
  const e = strip(expression);
  if (isSafe(e)) return true;
  if (ts.isIdentifier(e)) {
    const sym = e.parent && ts.isShorthandPropertyAssignment(e.parent) && e.parent.name === e
      ? checker.getShorthandAssignmentValueSymbol(e.parent) : symbolAt(e);
    return acceptableDecl(sym?.valueDeclaration, depth);
  }
  if (ts.isTemplateExpression(e)) {
    const parts = e.templateSpans.map((span) => span.expression);
    return parts.some((x) => acceptable(x, depth + 1)) && parts.every((x) => acceptable(x, depth + 1) || isInert(x));
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (acceptable(e.left, depth + 1) || acceptable(e.right, depth + 1))
      && [e.left, e.right].every((x) => acceptable(x, depth + 1) || isInert(x));
  }
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
    const nameNode = ts.isPropertyAccessExpression(e) ? e.name : e.argumentExpression;
    if (nameNode && nameText(nameNode) === 'uid' && verifiedClaims(e.expression)) return true;
    if (castOfOpaqueData(e.expression)) return false;
    return Boolean(nameNode) && acceptableProperty(checker.getSymbolAtLocation(nameNode), depth);
  }
  return false;
}

function checkKey(node, expression) {
  if (!acceptable(expression, 0)) {
    problems.push(
      `${where(node)}: limiter key is not derived from ${HELPER_NAME}(headers, scope): ${expression.getText()}`,
    );
  }
}

// Checks the `name` member of an object literal, following spreads to their literal. A sink
// argument must carry the key (`required`): a key that is in neither the literal nor a resolvable
// spread fails, because it could be anything.
function checkObjectKey(node, obj, name, required) {
  const { values, unresolved } = memberValues(obj, name);
  if (required && (unresolved || values.length === 0)) {
    problems.push(`${where(node)}: limiter ${name} is not in the object literal or in a spread that resolves to one`);
  }
  for (const value of values) checkKey(value, value);
}

function checkCall(call) {
  const name = sinkName(call);
  const args = call.arguments;
  if (name === 'consumeDurableRateLimit' || name === 'decideRateLimit') {
    const first = args[0] && strip(args[0]);
    if (first && ts.isObjectLiteralExpression(first)) checkObjectKey(call, first, 'key', true);
    else problems.push(`${where(call)}: ${name} argument is not an object literal with a key`);
  } else if (name === 'consumeRateLimit' && args[1]) {
    checkKey(call, args[1]);
  } else if ((name === 'getPriorAttempts' || name === 'recordAttempt') && args[0]) {
    checkKey(call, args[0]);
  }
  const decl = signatureDeclaration(call);
  const indexes = decl && keyParams.get(decl);
  if (indexes) {
    for (const index of indexes) if (args[index]) checkKey(call, args[index]);
  }
}

function scanSinks() {
  paramChanged = false;
  for (const sf of sources) {
    const visit = (n) => {
      if (ts.isCallExpression(n)) checkCall(n);
      if (ts.isObjectLiteralExpression(n)) checkObjectKey(n, n, 'rateLimitKey', false);
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = n.left;
        const leftName = ts.isPropertyAccessExpression(left) ? left.name
          : ts.isElementAccessExpression(left) ? left.argumentExpression : null;
        if (leftName && nameText(leftName) === 'rateLimitKey') checkKey(n, n.right);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return paramChanged;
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
