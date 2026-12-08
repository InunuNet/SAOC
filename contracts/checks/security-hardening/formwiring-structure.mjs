// Structural proof, built on the TypeScript AST, that a form route's exported POST handler runs
// the rate limiter before it touches the request body. Built to fail closed: the limiter must be
// a top-level statement of POST calling the imported consumeRateLimit directly, nothing before it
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

const isExported = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;

/** Strip wrappers that do not change which call runs: await, parentheses, `!`, `.prop`, casts. */
function unwrap(expr) {
  let node = expr;
  for (;;) {
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)
      || ts.isAsExpression(node) || ts.isPropertyAccessExpression(node)) node = node.expression;
    else if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) node = node.operand;
    else return node;
  }
}

/** The expression a top-level statement evaluates first: its expression, initializer or if-test. */
function statementExpressions(stmt) {
  if (ts.isExpressionStatement(stmt)) return [stmt.expression];
  if (ts.isIfStatement(stmt)) return [stmt.expression];
  if (ts.isVariableStatement(stmt)) {
    return stmt.declarationList.declarations.map((d) => d.initializer).filter(Boolean);
  }
  return [];
}

const isDirectLimiterCall = (expr) => {
  const call = unwrap(expr);
  return ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === LIMITER;
};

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
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings) continue;
    if (!ts.isNamedImports(stmt.importClause.namedBindings)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== LIMITER_MODULE) continue;
    for (const spec of stmt.importClause.namedBindings.elements) {
      if (spec.name.text === LIMITER && !spec.propertyName && !spec.isTypeOnly) specs.push(spec);
    }
  }
  return specs.length === 1 ? specs[0] : undefined;
}

function findHandler(sf) {
  const found = [];
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === HANDLER && stmt.body) {
      found.push({ fn: stmt, exported: isExported(stmt) });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const init = decl.initializer;
        if (ts.isIdentifier(decl.name) && decl.name.text === HANDLER && init
          && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          found.push({ fn: init, exported: isExported(stmt) });
        }
      }
    }
  }
  return found;
}

/** Statements before the limiter may use `request` only as `request.headers`. */
function misusedRequest(stmts) {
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
  stmts.forEach(visit);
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
  const handlers = findHandler(sf);
  if (handlers.length !== 1 || !handlers[0].exported) return fail(`no single exported ${HANDLER} handler`);
  const { fn } = handlers[0];
  const param = fn.parameters[0];
  if (!param || !ts.isIdentifier(param.name) || param.name.text !== REQUEST) {
    return fail(`${HANDLER} must take its request as a parameter named ${REQUEST}`);
  }
  const spec = limiterImport(sf);
  if (!spec) return fail(`${LIMITER} must be one named import from ${LIMITER_MODULE}`);
  if (bindingsOf(sf, LIMITER, spec).length > 0) return fail(`${LIMITER} is declared, assigned or shadowed`);
  if (bindingsOf(fn.body, REQUEST, null).length > 0) return fail(`${REQUEST} is redeclared inside ${HANDLER}`);

  const stmts = [...fn.body.statements];
  const limiterIndex = stmts.findIndex((s) => statementExpressions(s).some(isDirectLimiterCall));
  if (limiterIndex < 0) return fail(`${HANDLER} has no top-level statement calling ${LIMITER} directly`);
  const before = stmts.slice(0, limiterIndex);
  if (before.some((s) => ts.isReturnStatement(s) || ts.isThrowStatement(s))) {
    return fail(`a top-level return or throw makes the ${LIMITER} statement unreachable`);
  }
  const misuse = misusedRequest(before);
  if (misuse) return fail(`${REQUEST} is used before the rate limit other than as ${REQUEST}.headers`);

  const afterEnd = stmts[limiterIndex].getEnd();
  const reads = callsIn(stmts.slice(limiterIndex + 1)).some((call) =>
    ts.isIdentifier(call.expression) && call.expression.text === BODY_READER
    && call.arguments[0] && ts.isIdentifier(call.arguments[0]) && call.arguments[0].text === REQUEST
    && call.getStart(sf) >= afterEnd);
  if (!reads) return fail(`${HANDLER} never calls ${BODY_READER}(${REQUEST}, ...) after the rate limit`);
  return { ok: true, reason: 'limiter runs in POST before the body read' };
}
