/**
 * SEC-22 golden runner (spec stand-link-sec22). Drives the REAL pure modules with goldens/vectors.json
 * and the token cases below. Offline: no Firestore, no network, no child process, no server.
 *
 *   npx tsx .agent/memory/project/specs/stand-link-sec22/goldens/stand-link-sec22.golden.ts [--section NAME]
 *
 * Run from the repo root (tsconfig paths resolve '@/'). SEC22_IMPL_ROOT points it at another tree
 * (the architect used it to prove every section against goldens/reference and against mutants).
 * Exit 0 only when every case in the chosen sections passes.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SEC22_IMPL_ROOT ?? path.resolve(HERE, '../../../../../..');
const vectors = JSON.parse(readFileSync(path.join(HERE, 'vectors.json'), 'utf8')) as Record<string, unknown>;
const NOW = new Date(String(vectors.now));
const MIN = 60_000;

async function load<T>(relative: string): Promise<T> {
  return (await import(pathToFileURL(path.join(ROOT, relative)).href)) as T;
}

type Json = unknown;

/** Turns the vector encodings into runtime values. */
function hydrate(value: Json): unknown {
  if (value === '$undefined') return undefined;
  if (value === '$ledger20') {
    return Array.from({ length: 20 }, (_, i) => ({ attemptId: `old${i + 1}`, gateway: 'ozow', issuedInTestMode: false }));
  }
  // QA r1 finding 3: entries with an age. 5000 min is past the 72 h clearing window, 60 min is not.
  if (value === '$ledger20old' || value === '$ledger20fresh' || value === '$ledger20oldFirstHeld') {
    const minutesAgo = value === '$ledger20fresh' ? 60 : 5000;
    return Array.from({ length: 20 }, (_, i) => ({
      attemptId: `old${i + 1}`, gateway: 'ozow', issuedInTestMode: false,
      createdAt: { toMillis: () => NOW.getTime() - minutesAgo * MIN },
      gatewayPending: value === '$ledger20oldFirstHeld' && i === 0
        ? { rawStatus: 'PendingInvestigation', at: { toMillis: () => NOW.getTime() - 10 * MIN } }
        : null,
    }));
  }
  if (value === '$overflowFull') {
    return { count: 5000, keys: Array.from({ length: 5000 }, (_, i) => `k${i}`) };
  }
  if (value === '$exceptions50') {
    return Array.from({ length: 50 }, (_, i) => ({
      kind: 'duplicate', attemptId: `a${i}`, gatewayPaymentId: `p${i}`, grossAmountCents: 1, provider: 'ozow',
    }));
  }
  if (Array.isArray(value)) return value.map(hydrate);
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, Json>;
    if ('$ts' in obj) {
      const millis = NOW.getTime() + Number(obj.$ts) * MIN;
      return { toMillis: () => millis };
    }
    if ('$nanTs' in obj) return { toMillis: () => Number.NaN };
    if ('$date' in obj) return new Date(NOW.getTime() + Number(obj.$date) * MIN);
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(obj)) out[key] = hydrate(inner);
    return out;
  }
  return value;
}

function millisOf(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'object' && value !== null && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis(): number }).toMillis();
  }
  return null;
}

/** Deep-ish equality that compares dates and timestamps by millis. */
function same(actual: unknown, expected: unknown): boolean {
  const a = millisOf(actual);
  const e = millisOf(expected);
  if (a !== null || e !== null) return a === e;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => same(actual[i], v));
  }
  if (typeof expected === 'object' && expected !== null) {
    if (typeof actual !== 'object' || actual === null) return false;
    return Object.entries(expected).every(([k, v]) => same((actual as Record<string, unknown>)[k], v));
  }
  return Object.is(actual, expected);
}

function hasUndefinedOwnValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUndefinedOwnValue);
  if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    return Object.values(value).some((v) => v === undefined || hasUndefinedOwnValue(v));
  }
  return false;
}

const failures: string[] = [];
let passed = 0;
function check(condition: boolean, label: string): void {
  if (condition) passed += 1;
  else failures.push(label);
}

type V = Record<string, Json>;
const list = (name: string): V[] => (vectors[name] as V[]) ?? [];

const sections: Record<string, () => Promise<void>> = {
  async inflight() {
    const m = await load<typeof import('./reference/lib/stand-order-standing')>('lib/stand-order-standing.ts');
    check(m.STAND_ATTEMPT_IN_FLIGHT_MINUTES === 30, 'inflight: STAND_ATTEMPT_IN_FLIGHT_MINUTES is 30');
    for (const v of list('inFlight')) {
      const order = v.order === null ? undefined : (hydrate(v.order) as Record<string, unknown>);
      const got = m.isStandAttemptInFlight(order, NOW);
      check(got === v.expect, `inflight: ${String(v.name)} -> expected ${String(v.expect)}, got ${String(got)}`);
    }
    for (const v of list('outcome')) {
      const order = v.order === null ? undefined : (hydrate(v.order) as Record<string, unknown>);
      const got = m.decideStandOrderOutcome(v.mode as 'live' | 'sandbox', order, NOW);
      check(got === v.expect, `outcome: ${String(v.name)} -> expected ${String(v.expect)}, got ${got}`);
    }
  },

  async link() {
    const m = await load<typeof import('./reference/lib/vendor-stand-payment-link')>('lib/vendor-stand-payment-link.ts');
    for (const v of list('linkUse')) {
      const got = m.decideStandLinkUse({ tokenNonce: String(v.tokenNonce), record: hydrate(v.record) });
      check(same(got, v.expect) && same(v.expect, got), `link: ${String(v.name)} -> expected ${JSON.stringify(v.expect)}, got ${JSON.stringify(got)}`);
    }
    for (const v of list('revocation')) {
      const got = m.buildStandPaymentLinkRevocation({
        existing: hydrate(v.existing), freshNonce: String(v.freshNonce), now: NOW, revokedBy: String(v.revokedBy),
      });
      check(got.changed === v.expectChanged, `revoke: ${String(v.name)} -> changed expected ${String(v.expectChanged)}`);
      check(same(got.record, hydrate(v.expect)), `revoke: ${String(v.name)} -> record ${JSON.stringify(got.record)}`);
      check(!hasUndefinedOwnValue(got.record), `revoke: ${String(v.name)} -> record has an undefined value`);
      check(m.decideStandLinkUse({ tokenNonce: 'aa11', record: got.record }).ok === false, `revoke: ${String(v.name)} -> a revoked record must refuse every token`);
    }
    for (const v of list('adminView')) {
      const got = m.standPaymentLinkAdminView(hydrate(v.record), NOW);
      check(same(got, v.expect), `adminView: ${String(v.name)} -> got ${JSON.stringify(got)}`);
      check(!('nonce' in got), `adminView: ${String(v.name)} -> must never carry the nonce`);
    }
    const built = m.buildStandPaymentLinkRecord({ nonce: 'n1', issuedAt: NOW, expiresAt: new Date(NOW.getTime() + MIN) });
    check(built.revokedAt === null && built.revokedBy === null && built.issuedBy === null, 'record: builder coalesces optionals to null');
    check(!hasUndefinedOwnValue(built), 'record: builder leaves no undefined value');
    check(m.decideStandLinkUse({ tokenNonce: 'n1', record: built }).ok === true, 'record: the newest link is usable');
    let threw = false;
    try {
      m.buildStandPaymentLinkRecord({ nonce: '', issuedAt: NOW, expiresAt: NOW });
    } catch {
      threw = true;
    }
    check(threw, 'record: an empty nonce is refused loudly');
  },

  async ledger() {
    const m = await load<typeof import('./reference/lib/vendor-stand-attempts')>('lib/vendor-stand-attempts.ts');
    check(m.STAND_ATTEMPT_LEDGER_CAP === 20, 'ledger: cap is 20');
    for (const v of list('carryForward')) {
      const previous = v.previous === null ? undefined : (hydrate(v.previous) as Record<string, unknown>);
      const run = () => m.carryForwardOnReinitiate({ outcome: v.outcome as never, previous, now: NOW });
      if (v.expectThrow) {
        let threw = false;
        try { run(); } catch { threw = true; }
        check(threw, `ledger: ${String(v.name)} -> must throw`);
        continue;
      }
      const got = run();
      if (v.expectRefused) {
        check(got.ok === false && !got.ok && got.reason === v.expectRefused, `ledger: ${String(v.name)} -> expected refusal ${String(v.expectRefused)}, got ${JSON.stringify(got.ok ? got.supersededAttempts.map((e) => e.attemptId) : got)}`);
        continue;
      }
      if (!got.ok) {
        check(false, `ledger: ${String(v.name)} -> unexpected refusal ${got.reason}`);
        continue;
      }
      const ids = got.supersededAttempts.map((e) => e.attemptId);
      if (v.expectLedgerIds) check(same(ids, v.expectLedgerIds), `ledger: ${String(v.name)} -> ids ${JSON.stringify(ids)}`);
      if (v.expectLedgerLength !== undefined) check(ids.length === v.expectLedgerLength, `ledger: ${String(v.name)} -> length ${ids.length}`);
      if (v.expectFirstId) check(ids[0] === v.expectFirstId, `ledger: ${String(v.name)} -> first ${ids[0]}`);
      if (v.expectLastId) check(ids.at(-1) === v.expectLastId, `ledger: ${String(v.name)} -> last ${String(ids.at(-1))}`);
      if (v.expectMissingId) check(!ids.includes(String(v.expectMissingId)), `ledger: ${String(v.name)} -> ${String(v.expectMissingId)} must be evicted`);
      if ('expectOverflow' in v) check(same(got.paymentExceptionsOverflow, v.expectOverflow) && same(v.expectOverflow, got.paymentExceptionsOverflow), `ledger: ${String(v.name)} -> overflow ${JSON.stringify(got.paymentExceptionsOverflow)}`);
      if (v.expectExceptionCount !== undefined) check(got.paymentExceptions.length === v.expectExceptionCount, `ledger: ${String(v.name)} -> exceptions ${got.paymentExceptions.length}`);
      if (v.expectLast) check(same(got.supersededAttempts.at(-1), v.expectLast), `ledger: ${String(v.name)} -> last entry ${JSON.stringify(got.supersededAttempts.at(-1))}`);
      check(!hasUndefinedOwnValue(got), `ledger: ${String(v.name)} -> no undefined value in what initiate writes`);
    }

    // A gateway-Pending report for a superseded attempt is stored on its entry and keeps it payable.
    const oldEntry = { attemptId: 's1', gateway: 'ozow', issuedInTestMode: false, createdAt: { toMillis: () => NOW.getTime() - 5000 * MIN } };
    const marker = { rawStatus: 'PendingInvestigation', attemptId: 's1', at: { toMillis: () => NOW.getTime() - MIN } };
    check(m.isStandAttemptStillPayable(oldEntry as never, NOW) === false, 'ledger: an attempt past the clearing window is no longer payable');
    const marked = m.markSupersededAttemptPending([oldEntry, { attemptId: 's2' }], 's1', marker);
    const markedEntry = marked?.find((e) => e.attemptId === 's1');
    check(same(markedEntry?.gatewayPending, marker), 'ledger: the Pending marker is stored on the superseded entry');
    check(markedEntry !== undefined && m.isStandAttemptStillPayable(markedEntry, NOW), 'ledger: a held superseded attempt stays payable');
    check(marked !== null && !hasUndefinedOwnValue(marked), 'ledger: the marked ledger has no undefined value');
    check(m.markSupersededAttemptPending([oldEntry], 'nope', marker) === null, 'ledger: an attempt not in the ledger is not marked');
    check(m.isStandAttemptStillPayable({ attemptId: 'u' } as never, NOW), 'ledger: an attempt whose age cannot be read counts as payable');
  },

  async settle() {
    const m = await load<typeof import('./reference/lib/vendor-stand-attempts')>('lib/vendor-stand-attempts.ts');
    for (const v of list('paidNotification')) {
      const order = v.order === null ? undefined : (hydrate(v.order) as Record<string, unknown>);
      const attempt = m.classifyStandNotificationAttempt(order, (v.notificationAttemptId as string | null) ?? null);
      check(attempt.kind === v.expectAttempt, `settle: ${String(v.name)} -> attempt ${attempt.kind}, expected ${String(v.expectAttempt)}`);
      if ('expectStamp' in v) check(m.stampForVerification(order, attempt) === v.expectStamp, `settle: ${String(v.name)} -> verification stamp`);
      const got = m.decideStandPaidNotification({ order, attempt, facts: v.facts as never });
      const exp = v.expect as Record<string, unknown>;
      const flat: Record<string, unknown> = { ...got };
      if (got.action === 'settle' && got.source === 'superseded') flat.entryAttemptId = got.entry.attemptId;
      delete flat.entry;
      check(same(flat, exp) && same(exp, flat), `settle: ${String(v.name)} -> expected ${JSON.stringify(exp)}, got ${JSON.stringify(flat)}`);
      check(m.sameStandPaidDecision(got, got), `settle: ${String(v.name)} -> a decision equals itself`);
    }
    const a = m.decideStandPaidNotification({
      order: { status: 'pending', attemptId: 'b2', gateway: 'ozow', amount: 1, issuedInTestMode: false },
      attempt: { kind: 'current' },
      facts: { providerId: 'ozow', gatewayPaymentId: 'x', grossAmountCents: 100 },
    });
    const b = m.decideStandPaidNotification({
      order: { status: 'paid', attemptId: 'b2', gatewayPaymentId: 'y', gateway: 'ozow', amount: 1, issuedInTestMode: false },
      attempt: { kind: 'current' },
      facts: { providerId: 'ozow', gatewayPaymentId: 'x', grossAmountCents: 100 },
    });
    check(!m.sameStandPaidDecision(a, b), 'settle: an order paid between pre-read and transaction changes the decision');
    const e1 = { attemptId: 'a1', amount: 1, expectedGatewayAmount: null, boothSize: 1, tier: null, gateway: 'ozow', issuedInTestMode: false, createdAt: null, supersededAt: NOW } as const;
    check(
      !m.sameStandPaidDecision({ action: 'settle', source: 'superseded', entry: e1 }, { action: 'settle', source: 'superseded', entry: { ...e1, attemptId: 'a9' } }),
      'settle: adopting a different attempt is a different decision',
    );

    const ad = vectors.adoption as Record<string, Json>;
    const order = hydrate(ad.order) as Record<string, unknown>;
    const entry = (order.supersededAttempts as Array<Record<string, unknown>>).find((x) => x.attemptId === ad.entryAttemptId);
    const patch = m.buildAdoptionPatch({ order, entry: entry as never, gatewayPaymentId: String(ad.gatewayPaymentId), paidAt: NOW, now: NOW });
    const exp = ad.expect as Record<string, unknown>;
    const { ledgerIds, ...fields } = exp;
    check(same(patch, fields), `adoption: patch ${JSON.stringify(patch)}`);
    const ids = (patch.supersededAttempts as Array<{ attemptId: string }>).map((x) => x.attemptId);
    check(same(ids, ledgerIds), `adoption: ledger ids ${JSON.stringify(ids)}`);
    check(!hasUndefinedOwnValue(patch), 'adoption: no undefined value in the patch');

    // QA r1 finding 6: a sparse ledger entry (no expectedGatewayAmount, tier, createdAt).
    const sparse = vectors.adoptionSparse as Record<string, Json>;
    const sparseOrder = hydrate(sparse.order) as Record<string, unknown>;
    const sparseEntry = (sparseOrder.supersededAttempts as Array<Record<string, unknown>>).find((x) => x.attemptId === sparse.entryAttemptId);
    const sparsePatch = m.buildAdoptionPatch({ order: sparseOrder, entry: sparseEntry as never, gatewayPaymentId: String(sparse.gatewayPaymentId), paidAt: NOW, now: NOW });
    check(same(sparsePatch, sparse.expect), `adoptionSparse: patch ${JSON.stringify(sparsePatch)}`);
    check(!hasUndefinedOwnValue(sparsePatch), `adoptionSparse: no undefined value in the patch ${JSON.stringify(sparsePatch, (_k, val) => (val === undefined ? '<undefined>' : val))}`);

    // QA r1 finding 1: once the gateway confirmed, the transaction acts on the FRESH order.
    for (const v of list('confirmedAction')) {
      const order = hydrate(v.order) as Record<string, unknown>;
      const attempt = m.classifyStandNotificationAttempt(order, (v.notificationAttemptId as string | null) ?? null);
      const decision = m.decideStandPaidNotification({ order, attempt, facts: v.facts as never });
      const got = m.actOnConfirmedStandPayment({ decision, order, facts: v.facts as never });
      const flat: Record<string, unknown> = { ...got };
      if (got.action === 'settle' && got.source === 'superseded') flat.entryAttemptId = got.entry.attemptId;
      delete flat.entry;
      check(same(flat, v.expect) && same(v.expect, flat), `confirmed: ${String(v.name)} -> expected ${JSON.stringify(v.expect)}, got ${JSON.stringify(flat)}`);
    }
  },

  async exceptions() {
    const m = await load<typeof import('./reference/lib/vendor-stand-attempts')>('lib/vendor-stand-attempts.ts');
    check(m.STAND_PAYMENT_EXCEPTIONS_CAP === 50, 'exceptions: cap is 50');
    for (const v of list('exceptions')) {
      const entry = { ...(v.entry as Record<string, unknown>), recordedAt: NOW } as never;
      const overflowIn = v.overflow === undefined ? undefined : hydrate(v.overflow) as { count: number; keys: string[] };
      if (overflowIn) overflowIn.keys = overflowIn.keys.map((k) => (k === '$keyOfEntry' ? m.standPaymentExceptionKey(entry) : k));
      const existing = hydrate(v.existing);
      const got = m.appendStandPaymentException(existing, entry, overflowIn);
      check(got.outcome === v.expect, `exceptions: ${String(v.name)} -> ${got.outcome}`);
      if (got.outcome === 'added') {
        check(got.exceptions.length === v.expectCount, `exceptions: ${String(v.name)} -> count ${got.exceptions.length}`);
        check(m.isStandPaymentExceptionRecorded(got.exceptions, entry, overflowIn), `exceptions: ${String(v.name)} -> recorded after the write`);
      }
      if (got.outcome === 'overflow') {
        check(got.overflow.count === v.expectOverflowCount, `exceptions: ${String(v.name)} -> overflow count ${got.overflow.count}`);
        check(got.keyStored === v.expectKeyStored, `exceptions: ${String(v.name)} -> keyStored ${String(got.keyStored)}`);
        check(m.isStandPaymentExceptionRecorded(existing, entry, got.overflow) === v.expectKeyStored, `exceptions: ${String(v.name)} -> a retry is recognised iff its key was stored`);
        check(got.overflow.keys.length <= m.STAND_PAYMENT_OVERFLOW_KEYS_CAP, `exceptions: ${String(v.name)} -> overflow keys within the cap`);
      }
      if (got.outcome === 'already-recorded') {
        check(m.isStandPaymentExceptionRecorded(existing, entry, overflowIn), `exceptions: ${String(v.name)} -> the pre-read sees it as recorded`);
      }
    }
    check(m.STAND_PAYMENT_OVERFLOW_KEYS_CAP === 5000, 'exceptions: overflow key cap is 5000');
    const k1 = m.standPaymentExceptionKey({ kind: 'duplicate', attemptId: 'a', gatewayPaymentId: 'p', grossAmountCents: 1, provider: 'ozow', recordedAt: NOW });
    const k2 = m.standPaymentExceptionKey({ kind: 'unmatched', attemptId: 'b', gatewayPaymentId: 'p', grossAmountCents: 9, provider: 'ozow', recordedAt: NOW });
    const k3 = m.standPaymentExceptionKey({ kind: 'duplicate', attemptId: 'a', gatewayPaymentId: 'p', grossAmountCents: 1, provider: 'payfast', recordedAt: NOW });
    check(k1 === k2 && k1 !== k3 && /^[0-9a-f]{64}$/.test(k1), 'exceptions: the overflow key follows the dedupe identity (provider and payment id)');
    const built = m.buildStandPaymentException({
      kind: 'unmatched', attemptId: null, facts: { providerId: 'payfast', gatewayPaymentId: '', grossAmountCents: Number.NaN }, recordedAt: NOW,
    });
    check(built.gatewayPaymentId === null && built.grossAmountCents === null && built.attemptId === null, 'exceptions: builder coalesces blanks to null');
    check(!hasUndefinedOwnValue(built), 'exceptions: builder leaves no undefined value');
  },

  async token() {
    const m = await load<typeof import('./reference/lib/vendor-stand-payment-token')>('lib/vendor-stand-payment-token.ts');
    const secret = 'golden-secret-not-real';
    const day = 24 * 60 * MIN;
    const minted = m.mintVendorStandPaymentToken({ vendorSubmissionId: 'sub-1', secret, now: NOW });
    const payload = JSON.parse(Buffer.from(minted.token.split('.')[0], 'base64url').toString('utf8')) as { n: string; s: string; e: number };
    check(typeof minted.nonce === 'string' && /^[0-9a-f]{32}$/.test(minted.nonce), 'token: mint returns a 128-bit hex nonce');
    check(minted.nonce === payload.n, 'token: the returned nonce is the one inside the token');
    check(Object.keys(payload).sort().join(',') === 'e,n,s', 'token: payload shape unchanged (s, e, n)');
    const verified = m.verifyVendorStandPaymentToken({ token: minted.token, secret, now: NOW });
    check(verified.ok === true && verified.ok && verified.nonce === minted.nonce, 'token: verify returns the same nonce');
    const second = m.mintVendorStandPaymentToken({ vendorSubmissionId: 'sub-1', secret, now: NOW });
    check(second.nonce !== minted.nonce, 'token: two mints at the same instant get different nonces');
    check(m.VENDOR_STAND_PAYMENT_TOKEN_MAX_TTL_MS === 30 * day, 'token: max TTL is 30 days');
    check(minted.expiresAt.getTime() === NOW.getTime() + 30 * day, 'token: default TTL is 30 days');
    const long = m.mintVendorStandPaymentToken({ vendorSubmissionId: 'sub-1', secret, now: NOW, ttlMs: 90 * day });
    check(long.expiresAt.getTime() === NOW.getTime() + 30 * day, 'token: an override above 30 days is clamped');
    const short = m.mintVendorStandPaymentToken({ vendorSubmissionId: 'sub-1', secret, now: NOW, ttlMs: 60 * MIN });
    check(short.expiresAt.getTime() === NOW.getTime() + 60 * MIN, 'token: a shorter override is kept');
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      let error: unknown = null;
      try {
        m.mintVendorStandPaymentToken({ vendorSubmissionId: 'sub-1', secret, now: NOW, ttlMs: bad });
      } catch (caught) {
        error = caught;
      }
      check(error instanceof RangeError, `token: ttlMs ${String(bad)} throws RangeError`);
    }
    const old = m.mintVendorStandPaymentToken({ vendorSubmissionId: 'sub-1', secret, now: new Date(NOW.getTime() - 31 * day) });
    const expired = m.verifyVendorStandPaymentToken({ token: old.token, secret, now: NOW });
    check(!expired.ok && expired.reason === 'expired', 'token: an expired link is refused as expired');
    const atEdge = m.verifyVendorStandPaymentToken({ token: minted.token, secret, now: minted.expiresAt });
    check(!atEdge.ok, 'token: a link is refused at its exact expiry instant');
  },
};

const only = process.argv.includes('--section') ? process.argv[process.argv.indexOf('--section') + 1] : null;
const chosen = only ? [only] : Object.keys(sections);
for (const name of chosen) {
  const run = sections[name];
  if (!run) {
    console.error(`unknown section ${name}; known: ${Object.keys(sections).join(', ')}`);
    process.exit(2);
  }
  try {
    await run();
  } catch (error) {
    failures.push(`${name}: threw ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} failure(s), ${passed} passed.`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`PASS: ${passed} golden checks across ${chosen.join(', ')}.`);
