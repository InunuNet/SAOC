// Structural proof, built on the TypeScript AST, that a form route's exported POST handler calls
// the rate limiter before it reads the request body. Comments, strings and functions nothing
// calls cannot satisfy it. Shared by check.mts (real routes) and formwiring-fixtures.mjs.
import ts from 'typescript';

const LIMITER = 'consumeRateLimit';
const BODY_READER = 'readJsonBodyWithinLimit';
const HANDLER = 'POST';

const isFunctionLike = (node) =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
  || ts.isMethodDeclaration(node);

const isExported = (node) =>
  (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;

/** Module-level functions by name: declarations and `const name = function/arrow`. */
function collectLocalFunctions(sf) {
  const found = new Map();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      found.set(stmt.name.text, { fn: stmt, exported: isExported(stmt) });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const init = decl.initializer;
        if (ts.isIdentifier(decl.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          found.set(decl.name.text, { fn: init, exported: isExported(stmt) });
        }
      }
    }
  }
  return found;
}

/**
 * Calls made while the function body runs, in source order. Nested function bodies are not
 * entered: a closure nobody calls must not count.
 */
function callsIn(fn) {
  const calls = [];
  const visit = (node) => {
    if (isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  if (fn.body) ts.forEachChild(fn.body, visit);
  return calls;
}

const calleeName = (call) => (ts.isIdentifier(call.expression) ? call.expression.text : null);

const readsRequestBody = (call) =>
  calleeName(call) === BODY_READER
  && call.arguments.length > 0
  && ts.isIdentifier(call.arguments[0])
  && call.arguments[0].text === 'request';

/**
 * @param {string} sourceText route source
 * @returns {{ ok: boolean, reason: string }}
 */
export function checkLimiterBeforeBodyRead(sourceText) {
  const sf = ts.createSourceFile('route.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const locals = collectLocalFunctions(sf);
  const post = locals.get(HANDLER);
  if (!post || !post.exported) return { ok: false, reason: `no exported ${HANDLER} handler` };

  const memo = new Map();
  const reachesLimiter = (name, trail) => {
    if (memo.has(name)) return memo.get(name);
    if (trail.has(name)) return false;
    const entry = locals.get(name);
    if (!entry) return false;
    const next = new Set(trail).add(name);
    const hit = callsIn(entry.fn).some(
      (call) => calleeName(call) === LIMITER || reachesLimiter(calleeName(call), next),
    );
    memo.set(name, hit);
    return hit;
  };

  let limiterAt = -1;
  let parseAt = -1;
  for (const call of callsIn(post.fn)) {
    const name = calleeName(call);
    const at = call.getStart(sf);
    const limits = name === LIMITER || (name !== null && name !== HANDLER && reachesLimiter(name, new Set([HANDLER])));
    if (limits && limiterAt < 0) limiterAt = at;
    if (readsRequestBody(call) && parseAt < 0) parseAt = at;
  }
  if (limiterAt < 0) return { ok: false, reason: `${LIMITER} is not called from ${HANDLER}` };
  if (parseAt < 0) return { ok: false, reason: `${HANDLER} never calls ${BODY_READER}(request`.concat(')') };
  if (limiterAt > parseAt) return { ok: false, reason: 'rate limit must run before the body is read' };
  return { ok: true, reason: 'limiter runs in POST before the body read' };
}
