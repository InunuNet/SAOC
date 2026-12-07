// Regression test: a single actor (limiter IP key or buyer email) may hold at most
// HELD_SEAT_CAP_PER_ACTOR unpaid seats (security audit F1 stop-gap). The counting rules are
// exercised on the real module; the route wiring (cap read inside the reservation transaction,
// uniform 429 body, hashed IP, no undefined write) is asserted on its source.
//   node --test scripts/checks/regressions/held-seat-cap.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const nodeRequire = createRequire(import.meta.url);

function loadTs(file, modules = {}) {
  const source = readFileSync(path.join(ROOT, file), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  const resolve = (name) => {
    if (name === 'node:crypto') return nodeRequire('node:crypto');
    assert.ok(Object.hasOwn(modules, name), `Unapproved module: ${name}`);
    return modules[name];
  };
  vm.runInNewContext(code, { module: loaded, exports: loaded.exports, require: resolve, String }, { filename: file });
  return loaded.exports;
}

const constants = loadTs('lib/tickets-constants.ts');
const cap = loadTs('lib/held-seat-cap.ts', { './tickets-constants': constants });
const CAP = constants.HELD_SEAT_CAP_PER_ACTOR;

test('the cap is 40', () => {
  assert.equal(CAP, 40);
});

test('40 seats are allowed, 41 are refused', () => {
  assert.equal(cap.wouldExceedHeldSeatCap(0, 40), false);
  assert.equal(cap.wouldExceedHeldSeatCap(0, 41), true);
  assert.equal(cap.wouldExceedHeldSeatCap(39, 1), false);
  assert.equal(cap.wouldExceedHeldSeatCap(40, 1), true);
});

test('another actor is unaffected: counts are per actor, never pooled', () => {
  assert.equal(cap.wouldExceedHeldSeatCap(40, 1), true);
  assert.equal(cap.wouldExceedHeldSeatCap(0, 1), false);
});

test('expired holds are excluded by the query, and the read is bounded and indexed', () => {
  const route = readFileSync(path.join(ROOT, 'app/api/tickets/checkout/route.ts'), 'utf8');
  // One scan serves both the IP and the buyer-email actor (activeHoldsOf): expired holds are left
  // out by the query, every read is bounded (a page limit, a page ceiling, a one-document probe past
  // the ceiling), and released holds are filtered in memory, never counted.
  const scan = route.slice(route.indexOf('const activeHoldsOf'), route.indexOf('const overCap'));
  assert.match(scan, /\.where\('expiresAt', '>', Timestamp\.now\(\)\)/);
  assert.match(scan, /\.limit\(BUYER_HOLD_SCAN_PAGE\)/);
  assert.match(scan, /page < BUYER_HOLD_SCAN_MAX_PAGES/);
  assert.match(scan, /\.limit\(1\)\.startAfter\(cursor\)/);
  assert.match(scan, /stillHoldsSeat\(doc\.data\(\)\)/);
  assert.match(scan, /HELD_SEAT_CAP_PER_ACTOR \+ 1/);
  assert.ok(Number.isInteger(constants.BUYER_HOLD_SCAN_PAGE) && constants.BUYER_HOLD_SCAN_PAGE > 0);
  assert.ok(Number.isInteger(constants.BUYER_HOLD_SCAN_MAX_PAGES) && constants.BUYER_HOLD_SCAN_MAX_PAGES > 0);
  const indexes = JSON.parse(readFileSync(path.join(ROOT, 'firestore.indexes.json'), 'utf8')).indexes;
  for (const field of ['holdIpHash', 'holdBuyerEmailHash']) {
    const found = indexes.some(
      (index) =>
        index.collectionGroup === 'tickets' &&
        index.fields.map((f) => f.fieldPath).join(',') === `status,${field},expiresAt`
    );
    assert.ok(found, `composite index for ${field}`);
  }
});

test('the IP key is hashed, keyed, deterministic and never raw', () => {
  const a = cap.hashHoldIpKey('secret-a', '203.0.113.9');
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.ok(!a.includes('203.0.113.9'));
  assert.equal(a, cap.hashHoldIpKey('secret-a', '203.0.113.9'));
  assert.notEqual(a, cap.hashHoldIpKey('secret-b', '203.0.113.9'));
  assert.notEqual(a, cap.hashHoldIpKey('secret-a', '203.0.113.10'));
  assert.equal(cap.hashHoldIpKey('secret-a', null), null);
});

test('the buyer email is stored only as a keyed hash', () => {
  const h = cap.hashHoldBuyerEmail('secret-a', 'alice@example.com');
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok(!h.includes('alice'));
  assert.notEqual(h, cap.hashHoldBuyerEmail('secret-a', 'bob@example.com'));
  assert.notEqual(h, cap.hashHoldIpKey('secret-a', 'alice@example.com'));
});

test('route wiring: cap read inside the transaction, uniform 429, before any write', () => {
  const route = readFileSync(path.join(ROOT, 'app/api/tickets/checkout/route.ts'), 'utf8');
  const tx = route.slice(route.indexOf('async function reserveTicket'));
  const capAt = tx.indexOf('isOverHeldSeatCap');
  assert.ok(capAt > tx.indexOf('db.runTransaction'), 'cap check is inside the transaction');
  assert.ok(capAt < tx.indexOf('writeMultiReservationPair('), 'cap check precedes the write');
  assert.match(tx, /\.where\('status', '==', RESERVED_STATUS\)\s*\.where\(field, '==', value\)/);
  assert.match(tx, /activeHoldsOf\(HOLD_IP_FIELD, holdIpHash\)/);
  assert.match(tx, /activeHoldsOf\(HOLD_EMAIL_FIELD, holdBuyerEmailHash\)/);
  assert.match(tx, /hashHoldIpKey\(input\.recoveryTokenSecret, input\.holdIpKey\)/);
  assert.match(route, /TOO_MANY_ATTEMPTS_MESSAGE = 'Too many attempts\. Please try again later\.'/);
  assert.match(
    route,
    /kind === 'held-seat-cap'\) \{[^}]*\{ error: TOO_MANY_ATTEMPTS_MESSAGE \}, \{ status: 429 \}/s
  );
});

test('stored fields never carry undefined (Firestore write safety)', () => {
  const builder = readFileSync(path.join(ROOT, 'lib/checkout-reservation.ts'), 'utf8');
  assert.match(builder, /holdIpHash: input\.holdIpHash \?\? null/);
  assert.match(builder, /holdBuyerEmailHash: input\.holdBuyerEmailHash \?\? null/);
});

test('email cap key: plus tags, case, whitespace and gmail dots collapse to one mailbox', () => {
  const n = cap.normaliseHoldEmail;
  assert.equal(n(' Alice+1@Example.com '), 'alice@example.com');
  assert.equal(n('alice+2@example.com'), 'alice@example.com');
  assert.equal(n('Alice.B+x@gmail.com'), 'aliceb@gmail.com');
  assert.equal(n('a.l.i.c.e@googlemail.com'), 'alice@googlemail.com');
  assert.equal(n('a.lice@example.com'), 'a.lice@example.com');
  assert.notEqual(n('bob@example.com'), n('alice@example.com'));
});

test('a missing index skips the cap with one PII-free warning; other errors propagate', async () => {
  const warnings = [];
  const missing = () => Promise.reject(Object.assign(new Error('9 FAILED_PRECONDITION: needs index alice@x.com'), { code: 9 }));
  const over = await cap.isOverHeldSeatCap({ ip: missing, email: missing }, 20, (m) => warnings.push(m));
  assert.equal(over, false);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('alice'));
  const boom = () => Promise.reject(new Error('unavailable'));
  await assert.rejects(cap.isOverHeldSeatCap({ ip: null, email: boom }, 1, () => {}), /unavailable/);
  const full = () => Promise.resolve({ size: 40 });
  assert.equal(await cap.isOverHeldSeatCap({ ip: null, email: full }, 1, () => {}), true);
  assert.equal(await cap.isOverHeldSeatCap({ ip: null, email: () => Promise.resolve({ size: 0 }) }, 40, () => {}), false);
});
