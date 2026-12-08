#!/usr/bin/env node
// vendor-stand-payment-confirm-gate F1 -- A2: source-level wiring discriminator on
// lib/vendor-stand-payment-notification.ts.
//
// THE DEFECT (verified by the team lead directly in source, 2026-09-02): the settlement
// handler's 'paid' branch flips a vendorStandOrders doc to 'paid' on nothing but its own inbound
// signature verification -- it never calls `paymentProvider.confirmNotification()`, the
// gateway's own out-of-band server-confirm round trip. lib/tickets-notification.ts (the sibling
// TICKET settlement path) already closed exactly this hole at its own step 8. Anyone holding the
// gateway passphrase (materially weaker than compromising the gateway itself) can forge a
// correctly-signed ITN and settle a stand order as paid with no money moving.
//
// This check proves the settlement handler's 'paid' branch:
//   (a) calls `paymentProvider.confirmNotification(notification)`
//   (b) BEFORE the write that flips the order to 'paid'
//       (`transaction.update(standOrderRef, { status: 'paid', ... })`)
//   (c) and that an unconfirmed result (`confirmation.confirmed` falsy, for ANY reason -- this
//       project's audited "assertion satisfiable by something that isn't the real property"
//       defect class means a check must never accept an implementation that special-cases one
//       failure reason, e.g. trusting `not-configured` as if it were a pass) is followed by a
//       `return` before that same write is ever reached.
//
// Source-level discriminator, self-tested against FOUR frozen fixtures: today's real unwired
// shape (no confirm call at all -- proves this check is not already vacuously satisfied),
// confirm-called-but-result-ignored (a call exists but nothing gates the write on it),
// confirm-called-after-the-write (the call exists and is checked, but too late to prevent the
// forged settlement), and a CORRECTLY-WIRED positive control (proves the discriminator is not
// simply rejecting everything -- a broken discriminator that fails every input would still make
// this check "pass" against unimplemented code, which is the exact false-positive shape this
// project has been burned by before).
//
// Run as: node contracts/checks/vendor-stand-payment-confirm-gate/check-confirm-gate-wiring.mjs

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

// Today's real pre-fix shape (2026-09-02 ground truth) -- amount guard, then straight to the
// submission read + write. No confirmNotification call anywhere.
const UNWIRED_FIXTURE = `
export async function POST(paymentProvider, request, deps) {
  await db.runTransaction(async (transaction) => {
    if (status === 'paid') {
      const orderAmountCents = Number.isFinite(order?.amount) ? Math.round(Number(order?.amount) * 100) : null;
      if (orderAmountCents === null || notification.grossAmountCents === null || notification.grossAmountCents !== orderAmountCents) {
        console.error('amount mismatch');
        return;
      }
      const submissionDoc = await transaction.get(submissionRef);
      const submission = submissionDoc.data();
      if (submission?.businessName && submission.contactPersonName) {
        paidNotice = { businessName: submission.businessName, contactPersonName: submission.contactPersonName, standOrderRef: notification.reference, contactEmail: submission.contactEmail ?? null, boothSize: order?.boothSize, amount: order?.amount };
      }
      const now = Timestamp.now();
      transaction.update(standOrderRef, { status: 'paid', paidAt: now, gatewayPaymentId: notification.gatewayPaymentId });
      transaction.update(submissionRef, { paymentReceived: true });
      return;
    }
  });
  return acknowledge();
}
`;

// A call exists, but nothing gates the write on its result -- the write happens unconditionally
// right after. A plausible half-fix: someone added the call to "log" the confirmation without
// realising the whole point is to BLOCK the write on failure.
const CONFIRM_IGNORED_FIXTURE = `
export async function POST(paymentProvider, request, deps) {
  await db.runTransaction(async (transaction) => {
    if (status === 'paid') {
      if (orderAmountCents === null || notification.grossAmountCents !== orderAmountCents) {
        return;
      }
      const confirmation = await paymentProvider.confirmNotification(notification);
      console.log('confirmation result', confirmation);
      const submissionDoc = await transaction.get(submissionRef);
      const submission = submissionDoc.data();
      paidNotice = { businessName: submission.businessName, contactPersonName: submission.contactPersonName, standOrderRef: notification.reference };
      const now = Timestamp.now();
      transaction.update(standOrderRef, { status: 'paid', paidAt: now, gatewayPaymentId: notification.gatewayPaymentId });
      transaction.update(submissionRef, { paymentReceived: true });
      return;
    }
  });
  return acknowledge();
}
`;

// A call exists AND is checked -- but only AFTER the write has already happened. The forged
// notification has already settled the order by the time the (too-late) rejection fires.
const CONFIRM_AFTER_WRITE_FIXTURE = `
export async function POST(paymentProvider, request, deps) {
  await db.runTransaction(async (transaction) => {
    if (status === 'paid') {
      if (orderAmountCents === null || notification.grossAmountCents !== orderAmountCents) {
        return;
      }
      const submissionDoc = await transaction.get(submissionRef);
      const submission = submissionDoc.data();
      const now = Timestamp.now();
      transaction.update(standOrderRef, { status: 'paid', paidAt: now, gatewayPaymentId: notification.gatewayPaymentId });
      transaction.update(submissionRef, { paymentReceived: true });
      const confirmation = await paymentProvider.confirmNotification(notification);
      if (!confirmation.confirmed) {
        console.error('too late, already written');
        return;
      }
      paidNotice = { businessName: submission.businessName, contactPersonName: submission.contactPersonName, standOrderRef: notification.reference };
      return;
    }
  });
  return acknowledge();
}
`;

// POSITIVE CONTROL -- the intended fix shape: confirm called, checked, gates the write. Proves
// the discriminator can actually accept a correct implementation (not just reject everything).
const CORRECTLY_WIRED_FIXTURE = `
export async function POST(paymentProvider, request, deps) {
  await db.runTransaction(async (transaction) => {
    if (status === 'paid') {
      if (orderAmountCents === null || notification.grossAmountCents !== orderAmountCents) {
        return;
      }
      const confirmation = await paymentProvider.confirmNotification(notification);
      if (!confirmation.confirmed) {
        console.error('[vendors/stand-payment] Server confirmation failed -- rejecting notification', { reason: confirmation.reason });
        return;
      }
      const submissionDoc = await transaction.get(submissionRef);
      const submission = submissionDoc.data();
      if (submission?.businessName && submission.contactPersonName) {
        paidNotice = { businessName: submission.businessName, contactPersonName: submission.contactPersonName, standOrderRef: notification.reference };
      }
      const now = Timestamp.now();
      transaction.update(standOrderRef, { status: 'paid', paidAt: now, gatewayPaymentId: notification.gatewayPaymentId });
      transaction.update(submissionRef, { paymentReceived: true });
      return;
    }
  });
  return acknowledge();
}
`;


// ---- Why this check parses rather than matches text ------------------------------------------
// SEC-22 (stand-link-sec22) moved the whole paid path out of the `if (status === 'paid')` block
// into settlePaid() (confirm, gate, then the settlement transaction) and the paid write into
// settleConfirmed(), so the check follows that one delegation. Codex QA round 7 on PR #379 showed
// that matching raw text accepts a confirm call or a write sitting in a comment, a string, dead
// code or an uncalled function. The static gate runs with no node_modules
// (contracts/checks/static-gate/README.md, rule 2), so the TypeScript compiler cannot be imported
// here. Instead a small lexer drops comments and keeps every string, template and regex literal as
// one opaque token, and every rule reads whole TOP-LEVEL statements of the block it inspects. Text
// in a comment or string never becomes a token, and a call nested in an `if`, another block or
// another function is never a top-level statement, so none of them can satisfy a rule.
//
// Scope: this is a backstop against an ACCIDENTAL refactor that drops or reorders the gate. The
// runtime proof is A3/A4/A5 (route-runner). Rounds 7 and 8 of Codex QA are covered as fixtures;
// it is deliberately not hardened against code written to fool it.

const PUNCTUATORS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '<<', '>>', '**',
];
const REGEX_AFTER_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do',
  'else', 'yield', 'await',
]);
const CONTROL_HEADS = new Set(['if', 'while', 'for', 'with']);
const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const BLOCK_STATEMENT_STARTS = new Set(['if', 'for', 'while', 'function', 'try', 'switch', 'class', '{']);
const STATEMENT_CONTINUATIONS = new Set(['else', 'catch', 'finally']);
const WRITE_METHODS = new Set(['update', 'set', 'delete', 'create', 'runTransaction']);

function skipQuoted(src, start) {
  const quote = src[start];
  for (let i = start + 1; i < src.length; i += 1) {
    if (src[i] === '\\') i += 1;
    else if (src[i] === quote) return i + 1;
    else if (src[i] === '\n') break;
  }
  throw new Error(`unterminated string at ${start}`);
}

function skipTemplate(src, start) {
  for (let i = start + 1; i < src.length; i += 1) {
    if (src[i] === '\\') i += 1;
    else if (src[i] === '`') return i + 1;
    else if (src[i] === '$' && src[i + 1] === '{') i = scan(src, i + 2, true, []) - 1;
  }
  throw new Error(`unterminated template at ${start}`);
}

function skipRegex(src, start) {
  let inClass = false;
  for (let i = start + 1; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\\') i += 1;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let end = i + 1;
      while (end < src.length && /[a-z]/i.test(src[end])) end += 1;
      return end;
    } else if (c === '\n') break;
  }
  throw new Error(`unterminated regex at ${start}`);
}

function regexAllowed(tokens) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.type === 'ident') return REGEX_AFTER_KEYWORDS.has(prev.value);
  if (prev.type !== 'punct') return false;
  // `if (x) /re/.test(s)`: a `)` closing a control-statement head starts a statement, so a `/`
  // after it opens a regex; after any other `)`, `]` or `}` it is division.
  if (prev.closesControlHead) return true;
  return !CLOSERS.has(prev.value);
}

/** Tokenises from `start`. With `stopAtClose`, stops after the `}` closing a template `${`. */
function scan(src, start, stopAtClose, out) {
  let depth = 0;
  let i = start;
  // One entry per open `(`: true when it opens an if/while/for/with head.
  const parens = [];
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === '/' && next === '/') {
      const end = src.indexOf('\n', i);
      i = end < 0 ? src.length : end;
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new Error(`unterminated comment at ${i}`);
      i = end + 2;
    } else if (c === '"' || c === "'") {
      const end = skipQuoted(src, i);
      out.push({ type: 'string', value: src.slice(i + 1, end - 1) });
      i = end;
    } else if (c === '`') {
      i = skipTemplate(src, i);
      out.push({ type: 'template', value: '`' });
    } else if (c === '/' && regexAllowed(out)) {
      i = skipRegex(src, i);
      out.push({ type: 'regex', value: '/' });
    } else if (/[A-Za-z_$]/.test(c)) {
      let end = i + 1;
      while (end < src.length && /[\w$]/.test(src[end])) end += 1;
      out.push({ type: 'ident', value: src.slice(i, end) });
      i = end;
    } else if (/[0-9]/.test(c)) {
      let end = i + 1;
      while (end < src.length && /[\w.]/.test(src[end])) end += 1;
      out.push({ type: 'number', value: src.slice(i, end) });
      i = end;
    } else {
      if (stopAtClose && c === '{') depth += 1;
      if (stopAtClose && c === '}') {
        if (depth === 0) return i + 1;
        depth -= 1;
      }
      const punct = PUNCTUATORS.find((p) => src.startsWith(p, i)) ?? c;
      const token = { type: 'punct', value: punct };
      if (punct === '(') {
        const prev = out[out.length - 1];
        // `tax.for(10)` or `a?.if(x)` is a property call, not a control head (Codex r9). An
        // object key `for: (x) => ...` never reaches here: its `(` follows the `:`.
        const member = is(out[out.length - 2], '.') || is(out[out.length - 2], '?.');
        parens.push(prev?.type === 'ident' && CONTROL_HEADS.has(prev.value) && !member);
      } else if (punct === ')') {
        token.closesControlHead = parens.pop() === true;
      }
      out.push(token);
      i += punct.length;
    }
  }
  if (stopAtClose) throw new Error('unterminated template expression');
  return i;
}

function lex(source) {
  const tokens = [];
  scan(source, 0, false, tokens);
  return tokens;
}

const is = (token, value) => token !== undefined && token.value === value && token.type !== 'string';

/** Index of the token closing the bracket opened at `open`. */
function closeOf(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'punct') continue;
    if (OPENERS.has(tokens[i].value)) depth += 1;
    if (CLOSERS.has(tokens[i].value)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error('unbalanced brackets');
}

function startsBlockStatement(tokens, start) {
  if (is(tokens[start], 'async')) return is(tokens[start + 1], 'function');
  return BLOCK_STATEMENT_STARTS.has(tokens[start]?.value) && tokens[start].type !== 'string';
}

/** The top-level statements of the block whose `{` is at `open`, as token arrays. */
function blockStatements(tokens, open) {
  const close = closeOf(tokens, open);
  const statements = [];
  let start = open + 1;
  let depth = 0;
  for (let i = open + 1; i < close; i += 1) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (OPENERS.has(t.value)) depth += 1;
    else if (CLOSERS.has(t.value)) {
      depth -= 1;
      const endsBlock = depth === 0 && t.value === '}' && startsBlockStatement(tokens, start);
      if (endsBlock && !STATEMENT_CONTINUATIONS.has(tokens[i + 1]?.value)) {
        statements.push(tokens.slice(start, i + 1));
        start = i + 1;
      }
    } else if (depth === 0 && t.value === ';') {
      statements.push(tokens.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < close) statements.push(tokens.slice(start, close));
  return statements;
}

/** `const|let x = await paymentProvider.confirmNotification(notification);` -> 'x', else null. */
function confirmVariable(statement) {
  const shape = ['', '', '=', 'await', 'paymentProvider', '.', 'confirmNotification', '(', 'notification', ')', ';'];
  if (statement.length !== shape.length) return null;
  if (!['const', 'let'].includes(statement[0].value) || statement[1].type !== 'ident') return null;
  for (let i = 2; i < shape.length; i += 1) {
    if (!is(statement[i], shape[i])) return null;
  }
  return statement[1].value;
}

const isExit = (statement) => is(statement[0], 'return') || is(statement[0], 'throw');

/** `if (!x.confirmed) { ...; return; }` (or `if (!x.confirmed) return;`): the guard returns on
 *  every unconfirmed result. The return must be a top-level statement of the consequent. */
function isReturningGate(statement, variable) {
  const head = ['if', '(', '!', variable, '.', 'confirmed', ')'];
  if (!head.every((value, i) => is(statement[i], value))) return false;
  const rest = statement.slice(head.length);
  // The rejection branch may log, set plain locals and return; it may not write (Codex r8).
  if (writes(rest)) return false;
  if (is(rest[0], 'return')) return true;
  if (!is(rest[0], '{')) return false;
  return blockStatements(rest, 0).some((inner) => is(inner[0], 'return'));
}

/** True when `paymentProvider` appears other than as `paymentProvider.<member>`: a const, let or
 *  var, a parameter, a destructuring or a shorthand property all bind or pass the name, and a local
 *  binding could stand in for the gateway's provider (Codex r8). Kept simple on purpose. */
function rebindsPaymentProvider(tokens) {
  return tokens.some(
    (t, i) => t.type === 'ident' && t.value === 'paymentProvider' && !is(tokens[i - 1], '.') && !is(tokens[i + 1], '.'),
  );
}

/** A Firestore write or transaction anywhere in the statement: `.update(`, `.set(`, ... */
function writes(statement) {
  return statement.some((t, i) => is(statement[i - 1], '.') && WRITE_METHODS.has(t.value) && is(statement[i + 1], '('));
}

const opensTransaction = (statement) =>
  statement.some((t, i) => is(statement[i - 1], '.') && is(t, 'runTransaction') && is(statement[i + 1], '('));

/** `transaction.update(standOrderRef, { status: 'paid'` as tokens; a string value must be 'paid'. */
function hasPaidWrite(tokens) {
  const shape = ['transaction', '.', 'update', '(', 'standOrderRef', ',', '{', 'status', ':'];
  for (let i = 0; i + shape.length < tokens.length; i += 1) {
    if (!shape.every((value, k) => is(tokens[i + k], value))) continue;
    const value = tokens[i + shape.length];
    if (value.type === 'string' && value.value === 'paid') return true;
  }
  return false;
}

/** The body tokens of the ONE function declared as `function name(` in this file; null when there
 *  is none or more than one (an ambiguous name fails closed too). */
function functionBodyOf(tokens, name) {
  const declarations = [];
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    if (is(tokens[i], 'function') && tokens[i + 1].value === name && is(tokens[i + 2], '(')) declarations.push(i);
  }
  if (declarations.length !== 1) return null;
  const paramsClose = closeOf(tokens, declarations[0] + 2);
  const open = tokens.findIndex((t, i) => i > paramsClose && is(t, '{'));
  return open < 0 ? null : { tokens, open };
}

/** True when the paid write is in `statement` or in a same-file function it calls directly. */
function reachesPaidWrite(tokens, statement) {
  if (hasPaidWrite(statement)) return true;
  return statement.some((t, i) => {
    if (t.type !== 'ident' || !is(statement[i + 1], '(') || is(statement[i - 1], '.')) return false;
    const body = functionBodyOf(tokens, t.value);
    return body !== null && hasPaidWrite(tokens.slice(body.open, closeOf(tokens, body.open) + 1));
  });
}

/** `await name(...);` as a whole top-level statement -> 'name', else null. */
function delegateCallName(statement) {
  if (!is(statement[0], 'await') || statement[1]?.type !== 'ident' || !is(statement[2], '(')) return null;
  const close = closeOf(statement, 2);
  return close === statement.length - 2 && is(statement[close + 1], ';') ? statement[1].value : null;
}

/** The `{` of the first `if (status === 'paid') {` in the code (comments and strings excluded). */
function paidBlockOpen(tokens) {
  const shape = ['if', '(', 'status', '===', null, ')', '{'];
  for (let i = 0; i + shape.length <= tokens.length; i += 1) {
    const literal = tokens[i + 4];
    const matches = shape.every((value, k) => value === null || is(tokens[i + k], value));
    if (matches && literal.type === 'string' && literal.value === 'paid') return i + shape.length - 1;
  }
  return -1;
}

/** Shared ordering rules: confirm first, then a returning gate, then the guarded statement, with
 *  no exit and no write before the gate. `guardedAt` is the index of the write or transaction. */
function orderingFailures(statements, confirmAt, guardedAt, where) {
  const failures = [];
  const variable = confirmVariable(statements[confirmAt]);
  if (guardedAt < confirmAt) {
    failures.push(
      `paymentProvider.confirmNotification() is called AFTER ${where} -- the forged notification has already settled the order by the time confirmation is checked`,
    );
    return failures;
  }
  if (statements.slice(0, guardedAt).some(isExit)) {
    failures.push(`an unconditional return before ${where} leaves the confirm call or its gate unreachable`);
  }
  if (statements.slice(0, confirmAt).some(writes)) {
    failures.push(`a Firestore write runs before paymentProvider.confirmNotification() is called`);
  }
  const gateAt = statements.findIndex((s, i) => i > confirmAt && i < guardedAt && isReturningGate(s, variable));
  if (gateAt < 0) {
    failures.push(
      `nothing between the confirm call and ${where} checks ${variable}.confirmed and returns on failure -- an unconfirmed notification still falls through to the write`,
    );
  } else if (statements.slice(confirmAt + 1, gateAt).some(writes)) {
    failures.push('a Firestore write runs between the confirm call and its gate');
  }
  return failures;
}

/** The original inline shape: the paid block itself confirms, gates and writes 'paid'. */
function inlineFailures(statements, confirmAt) {
  const writeAt = statements.findIndex((s) => is(s[0], 'transaction') && hasPaidWrite(s));
  if (writeAt < 0) {
    return ["could not locate the transaction.update(standOrderRef, { status: 'paid', ... }) write inside the 'paid' branch"];
  }
  const failures = orderingFailures(statements, confirmAt, writeAt, "the order is already written 'paid'");
  if (rebindsPaymentProvider(statements.flat())) {
    failures.push("the 'paid' branch declares or rebinds paymentProvider -- failing closed");
  }
  return failures;
}

/** The SEC-22 shape: the paid block hands over to one same-file function, which must confirm,
 *  gate, and only then open the transaction that reaches the paid write. */
function delegatedFailures(tokens, statements) {
  const callAt = statements.findIndex((s) => delegateCallName(s) !== null);
  if (callAt < 0) {
    return [
      "paymentProvider.confirmNotification(notification) is never called inside the 'paid' branch, and the branch delegates to no function",
    ];
  }
  const name = delegateCallName(statements[callAt]);
  const failures = [];
  // Exactly `await name();`, optionally followed by `return;`. The delegate's early return on an
  // unconfirmed result only leaves the delegate, so any statement after the call would still run
  // (Codex r8), and any statement before it would run unconfirmed.
  const onlyReturnAfter = statements.length === 2 && statements[1].length === 2 && is(statements[1][0], 'return');
  if (callAt !== 0 || statements[callAt].length !== 5 || (statements.length !== 1 && !onlyReturnAfter)) {
    failures.push(
      `the 'paid' branch must be exactly \`await ${name}();\`, optionally followed by \`return;\` -- any other statement before or after the call is not gated by confirmation`,
    );
  }
  const body = functionBodyOf(tokens, name);
  if (!body) {
    failures.push(`the 'paid' branch calls ${name}(), which is not one function declared in this file -- failing closed`);
    return failures;
  }
  if (rebindsPaymentProvider(tokens.slice(body.open, closeOf(tokens, body.open) + 1))) {
    failures.push(
      `${name}() declares or rebinds paymentProvider, so its confirmNotification() may not be the gateway's -- failing closed`,
    );
  }
  const inner = blockStatements(tokens, body.open);
  const confirmAt = inner.findIndex((s) => confirmVariable(s) !== null);
  if (confirmAt < 0) {
    failures.push(
      `paymentProvider.confirmNotification(notification) is never called as a top-level statement of ${name}(), the 'paid' branch's delegate`,
    );
    return failures;
  }
  const transactionAt = inner.findIndex(opensTransaction);
  if (transactionAt < 0) {
    failures.push(`${name}() opens no transaction at its top level, so the paid write could not be located`);
    return failures;
  }
  failures.push(...orderingFailures(inner, confirmAt, transactionAt, `${name}()'s first runTransaction`));
  if (!reachesPaidWrite(tokens, inner[transactionAt])) {
    failures.push(
      `could not locate the transaction.update(standOrderRef, { status: 'paid', ... }) write reachable from ${name}()'s transaction`,
    );
  }
  return failures;
}

function isGated(source) {
  let tokens;
  try {
    tokens = lex(source);
  } catch (error) {
    return { gated: false, failures: [`could not parse the source: ${error.message}`] };
  }
  const open = paidBlockOpen(tokens);
  if (open < 0) {
    return { gated: false, failures: ["could not locate the if (status === 'paid') { ... } block"] };
  }
  const statements = blockStatements(tokens, open);
  const confirmAt = statements.findIndex((s) => confirmVariable(s) !== null);
  const failures = confirmAt >= 0 ? inlineFailures(statements, confirmAt) : delegatedFailures(tokens, statements);
  return { gated: failures.length === 0, failures };
}

// ---- Delegated fixtures (SEC-22 shape) --------------------------------------------------------
// As lib/vendor-stand-payment-notification.ts has it since stand-link-sec22: the paid block calls
// settlePaid(); settlePaid confirms, returns when unconfirmed, then opens the transaction, whose
// settleConfirmed() does the paid write. Every negative differs from the positive in one place.
const DELEGATED_CONFIRM = `
  const confirmation = await paymentProvider.confirmNotification(notification);
  statusCheckFailed = !confirmation.confirmed && confirmation.reason === 'request-failed';
  if (!confirmation.confirmed) {
    console.error('[vendors/stand-payment] Server confirmation failed -- rejecting notification', {
      provider: paymentProvider.id,
      reason: confirmation.reason,
    });
    return;
  }`;
const DELEGATED_TRANSACTION = `
  await db.runTransaction(async (transaction) => {
    const orderDoc = await transaction.get(standOrderRef);
    const order = orderDoc.data();
    if (!order) return;
    settleConfirmed(transaction, order);
  });`;
const PAID_WRITE = "transaction.update(standOrderRef, { status: 'paid', paidAt: now, gatewayPaymentId });";
function delegatedFixture({
  paidBlock = 'await settlePaid();\n      return;',
  settlePaidBody = `${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
  settleConfirmedWrite = PAID_WRITE,
  extraFunctions = '',
} = {}) {
  return `
export async function POST(paymentProvider, request, deps) {
  const redacted = message.replace(/[^\\s@]+@[^\\s@]+/g, '[email]');
  const label = \`order \${vendorSubmissionId} {not code}\`;
  async function settle() {
    if (status === 'paid') {
      ${paidBlock}
    }
  }
  async function settlePaid() {
    const preDecision = decideStandPaidNotification({ order: preOrder, attempt, facts });
    if (preDecision.action === 'replay') return;
${settlePaidBody}
  }
  function settleConfirmed(transaction, order) {
    const now = Timestamp.now();
    if (order.superseded) {
      transaction.update(standOrderRef, buildAdoptionPatch({ order }));
    } else {
      ${settleConfirmedWrite}
    }
    transaction.update(submissionRef, { paymentReceived: true });
  }
${extraFunctions}
  await settle();
  return acknowledge();
}
`;
}

const PENDING_WRITE = "transaction.update(standOrderRef, { status: 'pending', paidAt: now, gatewayPaymentId });";
const DELEGATED_FIXTURES = {
  // Positive control for the delegated shape: must be ACCEPTED.
  DELEGATED_POSITIVE: [delegatedFixture(), true],
  // The confirm call removed from the delegated function (Codex r7: deleted_confirm).
  DELEGATED_NO_CONFIRM: [delegatedFixture({ settlePaidBody: DELEGATED_TRANSACTION }), false],
  // The confirm call placed after the first runTransaction (confirm_after_transaction).
  DELEGATED_CONFIRM_AFTER_TRANSACTION: [
    delegatedFixture({ settlePaidBody: `${DELEGATED_TRANSACTION}\n${DELEGATED_CONFIRM}` }),
    false,
  ],
  // The confirm call placed inside the transaction callback (confirm_inside_transaction).
  DELEGATED_CONFIRM_INSIDE_TRANSACTION: [
    delegatedFixture({
      settlePaidBody: `
  await db.runTransaction(async (transaction) => {
    ${DELEGATED_CONFIRM}
    const orderDoc = await transaction.get(standOrderRef);
    settleConfirmed(transaction, orderDoc.data());
  });`,
    }),
    false,
  ],
  // The !confirmed guard removed: the result is only logged (guard_removed).
  DELEGATED_NO_GATE: [
    delegatedFixture({
      settlePaidBody: `
  const confirmation = await paymentProvider.confirmNotification(notification);
  console.log('confirmation result', confirmation.reason);
${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // The !confirmed check present but not returning (guard_logs_only).
  DELEGATED_GATE_NOT_RETURNING: [
    delegatedFixture({
      settlePaidBody: `
  const confirmation = await paymentProvider.confirmNotification(notification);
  if (!confirmation.confirmed) {
    console.error('[vendors/stand-payment] Server confirmation failed', { reason: confirmation.reason });
  }
${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // The gate's return only in a comment.
  DELEGATED_GATE_RETURN_IN_COMMENT: [
    delegatedFixture({
      settlePaidBody: `
  const confirmation = await paymentProvider.confirmNotification(notification);
  if (!confirmation.confirmed) {
    console.error('[vendors/stand-payment] Server confirmation failed');
    // return;
  }
${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // The paid block not calling the delegate at all.
  DELEGATED_BLOCK_NO_CALL: [delegatedFixture({ paidBlock: "console.log('paid');\n      return;" }), false],
  // The paid block writing 'paid' itself before handing over (paid_block_writes_first).
  DELEGATED_BLOCK_WRITES_FIRST: [
    delegatedFixture({
      paidBlock: `await db.runTransaction(async (transaction) => {
        transaction.update(standOrderRef, { status: 'paid', paidAt: Timestamp.now() });
      });
      await settlePaid();
      return;`,
    }),
    false,
  ],
  // The delegate name resolving to nothing in this file: fail closed (unknown_delegate).
  DELEGATED_UNRESOLVED: [delegatedFixture({ paidBlock: 'await settlePaidElsewhere();\n      return;' }), false],
  // The delegate's transaction never reaching a paid write.
  DELEGATED_NO_PAID_WRITE: [
    delegatedFixture({ settleConfirmedWrite: 'transaction.update(standOrderRef, { lastSeenAt: now });' }),
    false,
  ],
  // The paid write replaced by a pending one (paid_write_removed).
  DELEGATED_PAID_WRITE_REMOVED: [delegatedFixture({ settleConfirmedWrite: PENDING_WRITE }), false],
  // Codex r7: confirm and its gate inside `if (false) { ... }` (confirm_in_dead_code).
  DELEGATED_CONFIRM_IN_DEAD_CODE: [
    delegatedFixture({ settlePaidBody: `  if (false) {\n${DELEGATED_CONFIRM}\n  }\n${DELEGATED_TRANSACTION}` }),
    false,
  ],
  // Codex r7: confirm and its gate in a block comment (confirm_in_comment).
  DELEGATED_CONFIRM_IN_COMMENT: [
    delegatedFixture({ settlePaidBody: `  /*\n${DELEGATED_CONFIRM}\n  */\n${DELEGATED_TRANSACTION}` }),
    false,
  ],
  // Codex r7: confirm and its gate in a template literal (confirm_in_string).
  DELEGATED_CONFIRM_IN_STRING: [
    delegatedFixture({
      settlePaidBody: `  const unused = \`\n${DELEGATED_CONFIRM}\n  \`;\n${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Codex r7: confirm and its gate in a nested function nobody calls (confirm_in_uncalled_nested_function).
  DELEGATED_CONFIRM_IN_UNCALLED_NESTED_FUNCTION: [
    delegatedFixture({
      settlePaidBody: `  async function uncalled() {\n${DELEGATED_CONFIRM}\n  }\n${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Codex r7: confirm and its gate moved to a sibling function (confirm_in_different_sibling_function).
  DELEGATED_CONFIRM_IN_SIBLING_FUNCTION: [
    delegatedFixture({
      settlePaidBody: DELEGATED_TRANSACTION,
      extraFunctions: `  async function uncalled() {\n${DELEGATED_CONFIRM}\n  }`,
    }),
    false,
  ],
  // Confirm and its gate after an unconditional return: unreachable.
  DELEGATED_CONFIRM_AFTER_RETURN: [
    delegatedFixture({ settlePaidBody: `  return;\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}` }),
    false,
  ],
  // Codex r7: the paid write replaced by a pending one, the paid text left in a comment
  // (paid_write_only_in_comment).
  DELEGATED_PAID_WRITE_ONLY_IN_COMMENT: [
    delegatedFixture({ settleConfirmedWrite: `${PENDING_WRITE}\n      // ${PAID_WRITE}` }),
    false,
  ],
  // Codex r7: the delegate call only in a comment (delegate_call_only_in_comment).
  DELEGATED_CALL_ONLY_IN_COMMENT: [delegatedFixture({ paidBlock: '// await settlePaid();\n      return;' }), false],
  // Codex r7: the delegate call only in dead code (delegate_call_only_in_dead_code).
  DELEGATED_CALL_ONLY_IN_DEAD_CODE: [
    delegatedFixture({ paidBlock: 'if (false) await settlePaid();\n      return;' }),
    false,
  ],
  // Codex r8 #1 (after_delegate_write): a paid write after the call runs even when settlePaid
  // returned early on an unconfirmed result.
  DELEGATED_WRITE_AFTER_CALL: [
    delegatedFixture({
      paidBlock: "await settlePaid();\n      await standOrderRef.update({ status: 'paid' });\n      return;",
    }),
    false,
  ],
  // Codex r8 #2 (reject_branch_write): the rejection branch writes before it returns.
  DELEGATED_GATE_WRITES_BEFORE_RETURN: [
    delegatedFixture({
      settlePaidBody: `${DELEGATED_CONFIRM.replace('    return;', "    await standOrderRef.update({ status: 'paid' });\n    return;")}\n${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Codex r8 #3 (shadowed_provider): a local provider that always confirms.
  DELEGATED_SHADOWED_PROVIDER: [
    delegatedFixture({
      settlePaidBody: `  const paymentProvider = { confirmNotification: async () => ({ confirmed: true }) };\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Codex r8: confirm in an arrow function assigned but never called (confirm_in_arrow).
  DELEGATED_CONFIRM_IN_ARROW: [
    delegatedFixture({
      settlePaidBody: `  const unused = async () => {\n${DELEGATED_CONFIRM}\n  };\n${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Codex r8: confirm after a throw (confirm_after_throw).
  DELEGATED_CONFIRM_AFTER_THROW: [
    delegatedFixture({
      settlePaidBody: `  throw new Error('stop');\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Codex r8: confirm in a try whose catch swallows a rejected confirmation (confirm_try_swallow).
  DELEGATED_CONFIRM_TRY_SWALLOW: [
    delegatedFixture({
      settlePaidBody: `  try {\n${DELEGATED_CONFIRM}\n  } catch (error) { /* swallowed */ }\n${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Codex r8: a gate that returns on one branch only (gate_partial_return).
  DELEGATED_GATE_PARTIAL_RETURN: [
    delegatedFixture({
      settlePaidBody: `
  const confirmation = await paymentProvider.confirmNotification(notification);
  if (!confirmation.confirmed) {
    if (Math.random()) return;
  }
${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // Valid source the lexer must read, each placed before the confirm call: ACCEPTED.
  // Codex r8 #4 (regex_after_if_condition): a regex right after an if condition's `)`.
  LEXER_REGEX_AFTER_IF_CONDITION: [
    delegatedFixture({
      settlePaidBody: `  if (true) /\\{/.test('x');\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  // Codex r9: a property named like a keyword is a call, so the `/` after it is division.
  LEXER_PROPERTY_FOR_THEN_DIVISION: [
    delegatedFixture({
      settlePaidBody: `  const tax = { for: (amount: number) => amount * 0.15 }; console.log(tax.for(10) / 2);\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  LEXER_PROPERTY_IF_THEN_DIVISION: [
    delegatedFixture({
      settlePaidBody: `  const half = a.if(x) / 2;\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  LEXER_REGEX_BEFORE_CONFIRM: [
    delegatedFixture({
      settlePaidBody: `  const regex = /\\/\\/ \\{ \\} "test"/;\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  LEXER_DIVISION_BEFORE_CONFIRM: [
    delegatedFixture({
      settlePaidBody: `  const ratio = (8) / 2 / ratioBase;\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  LEXER_NESTED_TEMPLATE_BEFORE_CONFIRM: [
    delegatedFixture({
      settlePaidBody: `  const label = \`first \${\`second \${String({ x: 1 })}\`}\`;\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  LEXER_ESCAPED_QUOTE_BEFORE_CONFIRM: [
    delegatedFixture({
      settlePaidBody: `  const label = 'an \\'escaped\\' quote';\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  LEXER_SLASH_SLASH_IN_STRING: [
    delegatedFixture({
      settlePaidBody: `  const label = 'https://example.test/path';\n${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
  LEXER_COMMENT_INSIDE_CONFIRM: [
    delegatedFixture({
      settlePaidBody: `${DELEGATED_CONFIRM.replace(
        'await paymentProvider.confirmNotification(notification)',
        'await paymentProvider/* note */.confirmNotification(/* note */notification)',
      )}\n${DELEGATED_TRANSACTION}`,
    }),
    true,
  ],
};

const ALL_FIXTURES = {
  UNWIRED_FIXTURE: [UNWIRED_FIXTURE, false],
  CONFIRM_IGNORED_FIXTURE: [CONFIRM_IGNORED_FIXTURE, false],
  CONFIRM_AFTER_WRITE_FIXTURE: [CONFIRM_AFTER_WRITE_FIXTURE, false],
  CORRECTLY_WIRED_FIXTURE: [CORRECTLY_WIRED_FIXTURE, true],
  ...DELEGATED_FIXTURES,
};

// `--fixture NAME` judges that one fixture as if it were the target file: exit 0 when accepted,
// 1 when rejected. `--target PATH` judges another file the same way. Both let a reviewer prove
// each case by its own exit code.
function judgeAndExit(label, source) {
  const judged = isGated(source);
  judged.failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.log(`${label}: ${judged.gated ? 'ACCEPTED' : 'REJECTED'}`);
  process.exit(judged.gated ? 0 : 1);
}
const fixtureFlag = process.argv.indexOf('--fixture');
if (fixtureFlag >= 0) {
  const fixtureName = process.argv[fixtureFlag + 1];
  if (!(fixtureName in ALL_FIXTURES)) {
    console.error(`unknown fixture "${fixtureName}"; known: ${Object.keys(ALL_FIXTURES).join(', ')}`);
    process.exit(2);
  }
  judgeAndExit(fixtureName, ALL_FIXTURES[fixtureName][0]);
}
const targetFlag = process.argv.indexOf('--target');
if (targetFlag >= 0) {
  const targetFile = process.argv[targetFlag + 1];
  if (!targetFile || !existsSync(targetFile)) {
    console.error(`--target needs an existing file, got "${targetFile}"`);
    process.exit(2);
  }
  judgeAndExit(targetFile, readFileSync(targetFile, 'utf8'));
}

// Self-test: the discriminator must reject every known-bad fixture (the three inline ones and the
// delegated negatives) and accept every positive control and every valid lexer fixture.
for (const [name, [fixture, expected]] of Object.entries(ALL_FIXTURES)) {
  const selfTest = isGated(fixture);
  if (selfTest.gated !== expected) {
    console.error(
      `FAIL (self-test): discriminator ${expected ? 'rejected the CORRECT fixture' : 'accepted the KNOWN-BAD fixture'} "${name}" -- the discriminator itself is broken.`,
    );
    if (selfTest.failures.length) {
      selfTest.failures.forEach((f) => console.error(`  - ${f}`));
    }
    process.exit(1);
  }
}

const targetPath = path.join(REPO_ROOT, 'lib/vendor-stand-payment-notification.ts');
if (!existsSync(targetPath)) {
  console.error(`FAIL: ${targetPath} does not exist.`);
  process.exit(1);
}

const result = isGated(readFileSync(targetPath, 'utf8'));

if (!result.gated) {
  result.failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.error(`\n${result.failures.length} assertion(s) failed against ${targetPath}.`);
  process.exit(1);
}

console.log(
  "PASS: the 'paid' branch of lib/vendor-stand-payment-notification.ts calls " +
    'paymentProvider.confirmNotification(notification) (itself or through its same-file delegate) ' +
    'as a top-level statement before the order is written paid, and an unconfirmed result returns ' +
    'before that write; the discriminator rejects every known-bad fixture and accepts every ' +
    `valid one (${Object.keys(ALL_FIXTURES).length} fixtures).`,
);
process.exit(0);
