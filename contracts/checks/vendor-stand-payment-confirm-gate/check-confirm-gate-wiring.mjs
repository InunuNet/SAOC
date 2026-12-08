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

/** Finds { start, braceStart, end } for the FIRST `if (status === 'paid') {` block, brace-counted
 *  (a plain regex can't find the matching close brace of an arbitrarily-nested block). */
function findPaidBlock(source) {
  const openMatch = /if\s*\(\s*status\s*===\s*['"]paid['"]\s*\)\s*\{/.exec(source);
  if (!openMatch) return null;
  const braceStart = openMatch.index + openMatch[0].length - 1;
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return { start: openMatch.index, braceStart, end: i };
    }
  }
  return null;
}

const CONFIRM_REGEX = /paymentProvider\.confirmNotification\s*\(\s*notification\s*\)/;
const PAID_WRITE_REGEX = /transaction\.update\(\s*standOrderRef\s*,\s*\{\s*status:\s*['"]paid['"]/;
const GATE_REGEX = /confirmation\.confirmed[\s\S]{0,300}?return;/;
// `await settlePaid()`: a plain identifier call, never a member call such as `transaction.get(`.
const DELEGATE_CALL_REGEX = /\bawait\s+([A-Za-z_$][\w$]*)\s*\(/;
// Any Firestore write or transaction the paid block might run before handing over.
const ANY_WRITE_REGEX = /runTransaction\s*\(|\.update\s*\(|\.set\s*\(|\.delete\s*\(/;

/** Index of the brace that closes the one opened at `openIndex`, or -1. */
function matchingClose(source, openIndex, open, close) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === open) depth += 1;
    if (source[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The body of a function DECLARED in this same file (`function name(` or `async function
 *  name(`), brace-counted; null when there is no such declaration. Nothing else is resolved. */
function functionBody(source, name) {
  const escaped = name.replace(/\$/g, '\\$');
  const decl = new RegExp(`(?:async\\s+)?function\\s+${escaped}\\s*\\(`).exec(source);
  if (!decl) return null;
  const paramsClose = matchingClose(source, decl.index + decl[0].length - 1, '(', ')');
  if (paramsClose < 0) return null;
  const bodyOpen = source.indexOf('{', paramsClose);
  if (bodyOpen < 0) return null;
  const bodyClose = matchingClose(source, bodyOpen, '{', '}');
  return bodyClose < 0 ? null : source.slice(bodyOpen, bodyClose + 1);
}

/** True when the paid write sits in `text` or in a same-file function that `text` calls. */
function reachesPaidWrite(source, text) {
  if (PAID_WRITE_REGEX.test(text)) return true;
  for (const call of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const body = functionBody(source, call[1]);
    if (body && PAID_WRITE_REGEX.test(body)) return true;
  }
  return false;
}

/** The delegated shape: the paid block hands over to one same-file function, which must confirm,
 *  return on an unconfirmed result, and only then open the transaction that writes 'paid'. */
function isDelegateGated(source, block, delegateCall) {
  const failures = [];
  const name = delegateCall[1];
  if (ANY_WRITE_REGEX.test(block.slice(0, delegateCall.index))) {
    failures.push(`the 'paid' branch writes before it calls ${name}() -- that write is not gated by confirmation`);
  }
  const body = functionBody(source, name);
  if (!body) {
    failures.push(`the 'paid' branch calls ${name}(), which is not a function declared in this file -- failing closed`);
    return { gated: false, failures };
  }
  const confirmMatch = CONFIRM_REGEX.exec(body);
  if (!confirmMatch) {
    failures.push(`paymentProvider.confirmNotification(notification) is never called in ${name}(), the 'paid' branch's delegate`);
    return { gated: false, failures };
  }
  const txMatch = /runTransaction\s*\(/.exec(body);
  if (!txMatch) {
    failures.push(`${name}() opens no transaction, so the paid write could not be located`);
    return { gated: false, failures };
  }
  if (confirmMatch.index > txMatch.index) {
    failures.push(
      `paymentProvider.confirmNotification() is called after (or inside) ${name}()'s first runTransaction -- a replayed transaction could re-confirm, and the write is not gated`,
    );
    return { gated: false, failures };
  }
  if (PAID_WRITE_REGEX.test(body.slice(0, confirmMatch.index))) {
    failures.push(`${name}() writes the order 'paid' before it calls confirmNotification()`);
  }
  if (!GATE_REGEX.test(body.slice(confirmMatch.index, txMatch.index))) {
    failures.push(
      `${name}() calls confirmNotification() but nothing between the call and its first runTransaction checks confirmation.confirmed and returns -- an unconfirmed notification still reaches the write`,
    );
  }
  if (!reachesPaidWrite(source, body.slice(txMatch.index))) {
    failures.push(`could not locate the transaction.update(standOrderRef, { status: 'paid', ... }) write reachable from ${name}()'s transaction`);
  }
  return { gated: failures.length === 0, failures };
}

function isGated(source) {
  const failures = [];

  const paidBlock = findPaidBlock(source);
  if (!paidBlock) {
    failures.push("could not locate the if (status === 'paid') { ... } block");
    return { gated: false, failures };
  }
  const block = source.slice(paidBlock.braceStart, paidBlock.end + 1);

  const confirmMatch = CONFIRM_REGEX.exec(block);
  if (!confirmMatch) {
    // SEC-22 (stand-link-sec22) moved the whole paid path out of this block into settlePaid()
    // (confirm, gate, then the settlement transaction) and the paid write into settleConfirmed().
    // When the block confirms nothing itself, follow the one function it delegates to.
    const delegateCall = DELEGATE_CALL_REGEX.exec(block);
    if (!delegateCall) {
      failures.push(
        "paymentProvider.confirmNotification(notification) is never called inside the 'paid' branch, and the branch delegates to no function",
      );
      return { gated: false, failures };
    }
    return isDelegateGated(source, block, delegateCall);
  }
  const confirmIdx = confirmMatch.index;

  const writeMatch = PAID_WRITE_REGEX.exec(block);
  if (!writeMatch) {
    failures.push("could not locate the transaction.update(standOrderRef, { status: 'paid', ... }) write inside the 'paid' branch");
    return { gated: false, failures };
  }
  const writeIdx = writeMatch.index;

  if (confirmIdx > writeIdx) {
    failures.push(
      "paymentProvider.confirmNotification() is called AFTER the order is already written 'paid' -- the forged notification has already settled the order by the time confirmation is checked",
    );
  }

  // The stretch of source between the confirm call and the write must contain a guard that (a)
  // references confirmation.confirmed and (b) returns -- i.e. an unconfirmed result must abort
  // BEFORE the write, for any reason, not just a specific one.
  const between = confirmIdx < writeIdx ? block.slice(confirmIdx, writeIdx) : '';
  if (confirmIdx < writeIdx && !GATE_REGEX.test(between)) {
    failures.push(
      'a call to confirmNotification() exists before the write, but nothing between the call and the write checks confirmation.confirmed and returns on failure -- an unconfirmed notification still falls through to the write',
    );
  }

  return { gated: failures.length === 0, failures };
}

// SEC-22 delegated shape, as lib/vendor-stand-payment-notification.ts has it since stand-link-sec22:
// the paid block calls settlePaid(); settlePaid confirms, returns when unconfirmed, then opens
// the transaction, whose settleConfirmed() does the paid write. Each part is swappable so every
// negative fixture differs from the positive control in exactly one place.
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
function delegatedFixture({
  paidBlock = 'await settlePaid();\n      return;',
  settlePaidBody = `${DELEGATED_CONFIRM}\n${DELEGATED_TRANSACTION}`,
  settleConfirmedWrite = "transaction.update(standOrderRef, { status: 'paid', paidAt: now, gatewayPaymentId });",
} = {}) {
  return `
export async function POST(paymentProvider, request, deps) {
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
    ${settleConfirmedWrite}
    transaction.update(submissionRef, { paymentReceived: true });
  }
  await settle();
  return acknowledge();
}
`;
}

const DELEGATED_FIXTURES = {
  // Positive control for the delegated shape: must be ACCEPTED.
  DELEGATED_POSITIVE: [delegatedFixture(), true],
  // The confirm call removed from the delegated function.
  DELEGATED_NO_CONFIRM: [delegatedFixture({ settlePaidBody: DELEGATED_TRANSACTION }), false],
  // The confirm call placed after the first runTransaction.
  DELEGATED_CONFIRM_AFTER_TRANSACTION: [
    delegatedFixture({ settlePaidBody: `${DELEGATED_TRANSACTION}\n${DELEGATED_CONFIRM}` }),
    false,
  ],
  // The confirm call placed inside the transaction callback.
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
  // The !confirmed early return missing: the result is only logged.
  DELEGATED_NO_GATE: [
    delegatedFixture({
      settlePaidBody: `
  const confirmation = await paymentProvider.confirmNotification(notification);
  console.log('confirmation result', confirmation.reason);
${DELEGATED_TRANSACTION}`,
    }),
    false,
  ],
  // The !confirmed check present but not returning: it falls through to the transaction.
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
  // The paid block not calling the delegate at all.
  DELEGATED_BLOCK_NO_CALL: [delegatedFixture({ paidBlock: "console.log('paid');\n      return;" }), false],
  // The paid block writing 'paid' itself before handing over.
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
  // The delegate name resolving to nothing in this file: fail closed.
  DELEGATED_UNRESOLVED: [delegatedFixture({ paidBlock: 'await settlePaidElsewhere();\n      return;' }), false],
  // The delegate's transaction never reaching a paid write.
  DELEGATED_NO_PAID_WRITE: [
    delegatedFixture({ settleConfirmedWrite: "transaction.update(standOrderRef, { lastSeenAt: now });" }),
    false,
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
// 1 when rejected. Lets a reviewer prove each negative fixture fails by its own exit code.
const fixtureFlag = process.argv.indexOf('--fixture');
if (fixtureFlag >= 0) {
  const fixtureName = process.argv[fixtureFlag + 1];
  if (!(fixtureName in ALL_FIXTURES)) {
    console.error(`unknown fixture "${fixtureName}"; known: ${Object.keys(ALL_FIXTURES).join(', ')}`);
    process.exit(2);
  }
  const judged = isGated(ALL_FIXTURES[fixtureName][0]);
  judged.failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.log(`${fixtureName}: ${judged.gated ? 'ACCEPTED' : 'REJECTED'}`);
  process.exit(judged.gated ? 0 : 1);
}

// Self-test: the discriminator must reject every known-bad fixture (the three inline ones and the
// delegated negatives) and accept both positive controls.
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
    'before the order is written paid, and an unconfirmed result returns before that write; the ' +
    `discriminator rejects every known-bad fixture and accepts both positive controls ` +
    `(${Object.keys(ALL_FIXTURES).length} fixtures).`,
);
process.exit(0);
