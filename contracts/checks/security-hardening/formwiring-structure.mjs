// Structural proof, built on the TypeScript AST, that a form route's exported POST handler runs
// the rate limiter before it touches the request body. Built to fail closed: the limiter must be
// a single-purpose top-level statement of POST calling the imported consumeRateLimit directly,
// POST takes exactly one plain `request` parameter, nothing before the limiter (or in its arguments)
// may use `request` except `request.headers`, and a body read must follow it. Comments, strings,
// helpers, conditionals and shadowed names cannot satisfy it. Shared by check.mts and
// formwiring-fixtures.mjs.
import ts from 'typescript';

const LIMITER = 'consumeRateLimit';
const LIMITER_MODULE = '@/lib/newsletter-rate-limit';
const BODY_READER = 'readJsonBodyWithinLimit';
const HANDLER = 'POST';
const REQUEST = 'request';

const fail = (reason) => ({ ok: false, reason });

const isFunctionLike = (node) =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
  || ts.isMethodDeclaration(node);

/** Strip only await and parentheses: nothing else may wrap the limiter call. */
function stripAwait(expr) {
  let node = expr;
  while (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

const asLimiterCall = (expr) => {
  const call = stripAwait(expr);
  return ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === LIMITER
    ? call
    : null;
};

/**
 * The limiter call when the statement is single-purpose: `[const|let] x = [await] limiter(...)`
 * with exactly one declarator, `[await] limiter(...);`, or `if (![await] limiter(...))`.
 */
function limiterCallOf(stmt) {
  if (ts.isExpressionStatement(stmt)) return asLimiterCall(stmt.expression);
  if (ts.isVariableStatement(stmt)) {
    const decls = stmt.declarationList.declarations;
    return decls.length === 1 && decls[0].initializer ? asLimiterCall(decls[0].initializer) : null;
  }
  if (ts.isIfStatement(stmt)) {
    const test = stripAwait(stmt.expression);
    const negated = ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken;
    return negated ? asLimiterCall(test.operand) : null;
  }
  return null;
}

/** Does this identifier node declare (or assign) a binding rather than just reference one? */
function bindsName(node) {
  const parent = node.parent;
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)
    || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isBindingElement(parent)
    || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) && parent.name === node) return true;
  if (ts.isImportSpecifier(parent)) return true;
  return ts.isBinaryExpression(parent) && parent.left === node
    && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
    && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
}

/** Every identifier named `name` that declares or assigns it, outside the given node. */
function bindingsOf(root, name, except) {
  const hits = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === name && node.parent !== except && bindsName(node)) hits.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return hits;
}

/** The one import of consumeRateLimit, from the module the real routes use; undefined otherwise. */
function limiterImport(sf) {
  const specs = [];
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings || stmt.importClause.isTypeOnly) continue;
    if (!ts.isNamedImports(stmt.importClause.namedBindings)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== LIMITER_MODULE) continue;
    for (const spec of stmt.importClause.namedBindings.elements) {
      if (spec.name.text === LIMITER && !spec.propertyName && !spec.isTypeOnly) specs.push(spec);
    }
  }
  return specs.length === 1 ? specs[0] : undefined;
}

function usesArguments(fn) {
  let found = false;
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === 'arguments') found = true;
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** The handler must be exactly `export async function POST(request ...)`, declared once. */
function findHandler(sf) {
  const decls = sf.statements.filter((s) => ts.isFunctionDeclaration(s) && s.name?.text === HANDLER);
  if (decls.length !== 1 || !decls[0].body) return null;
  const fn = decls[0];
  const flags = ts.getCombinedModifierFlags(fn);
  const plain = (flags & ts.ModifierFlags.Export) !== 0 && (flags & ts.ModifierFlags.Async) !== 0
    && (flags & ts.ModifierFlags.Default) === 0 && !fn.asteriskToken;
  if (!plain) return null;
  // Any other binding, assignment or export specifier named POST could rebind the handler.
  if (bindingsOf(sf, HANDLER, fn).length > 0) return null;
  return fn;
}

const exportsHandlerByName = (sf) => {
  let found = false;
  const visit = (node) => {
    if (ts.isExportSpecifier(node) && (node.name.text === HANDLER || node.propertyName?.text === HANDLER)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

/** Function declarations are hoisted, so none may sit anywhere inside POST. */
function hasNestedFunctionDeclaration(fn) {
  let found = false;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node)) found = true;
    ts.forEachChild(node, visit);
  };
  fn.body.statements.forEach(visit);
  return found;
}

/** Nodes that run before the limiter body may use `request` only as `request.headers`. */
function misusedRequest(nodes) {
  let misuse = null;
  const visit = (node) => {
    if (misuse) return;
    if (ts.isIdentifier(node) && node.text === REQUEST) {
      const p = node.parent;
      const isPropName = ts.isPropertyAccessExpression(p) && p.name === node;
      const isHeaders = ts.isPropertyAccessExpression(p) && p.expression === node && p.name.text === 'headers';
      if (!isPropName && !isHeaders) misuse = node;
    }
    ts.forEachChild(node, visit);
  };
  nodes.forEach(visit);
  return misuse;
}

/** Calls made while the statements run, in source order; nested function bodies are skipped. */
function callsIn(stmts) {
  const calls = [];
  const visit = (node) => {
    if (isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  stmts.forEach(visit);
  return calls;
}

/**
 * @param {string} sourceText route source
 * @returns {{ ok: boolean, reason: string }}
 */
export function checkLimiterBeforeBodyRead(sourceText) {
  const sf = ts.createSourceFile('route.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const fn = findHandler(sf);
  if (!fn || exportsHandlerByName(sf)) {
    return fail(`${HANDLER} must be exactly one \`export async function ${HANDLER}\`, never rebound or re-exported`);
  }
  if (hasNestedFunctionDeclaration(fn)) return fail(`${HANDLER} must not contain a function declaration`);
  if (fn.parameters.length !== 1) return fail(`${HANDLER} must take exactly one parameter`);
  const param = fn.parameters[0];
  if (!ts.isIdentifier(param.name) || param.name.text !== REQUEST || param.initializer || param.dotDotDotToken) {
    return fail(`${HANDLER} must take one plain parameter named ${REQUEST}, no default or rest`);
  }
  if (usesArguments(fn)) return fail(`${HANDLER} must not use \`arguments\``);
  const spec = limiterImport(sf);
  if (!spec) return fail(`${LIMITER} must be one named import from ${LIMITER_MODULE}`);
  if (bindingsOf(sf, LIMITER, spec).length > 0) return fail(`${LIMITER} is declared, assigned or shadowed`);
  if (bindingsOf(fn.body, REQUEST, null).length > 0) return fail(`${REQUEST} is redeclared inside ${HANDLER}`);

  const stmts = [...fn.body.statements];
  const limiterIndex = stmts.findIndex((s) => limiterCallOf(s) !== null);
  if (limiterIndex < 0) return fail(`${HANDLER} has no single-purpose top-level ${LIMITER} statement`);
  const before = stmts.slice(0, limiterIndex);
  if (before.some((s) => ts.isReturnStatement(s) || ts.isThrowStatement(s))) {
    return fail(`a top-level return or throw makes the ${LIMITER} statement unreachable`);
  }
  const limiterCall = limiterCallOf(stmts[limiterIndex]);
  const misuse = misusedRequest([...before, ...limiterCall.arguments]);
  if (misuse) return fail(`${REQUEST} is used before the rate limit other than as ${REQUEST}.headers`);

  const afterEnd = stmts[limiterIndex].getEnd();
  const reads = callsIn(stmts.slice(limiterIndex + 1)).some((call) =>
    ts.isIdentifier(call.expression) && call.expression.text === BODY_READER
    && call.arguments[0] && ts.isIdentifier(call.arguments[0]) && call.arguments[0].text === REQUEST
    && call.getStart(sf) >= afterEnd);
  if (!reads) return fail(`${HANDLER} never calls ${BODY_READER}(${REQUEST}, ...) after the rate limit`);
  return { ok: true, reason: 'limiter runs in POST before the body read' };
}
