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
const NOW = Date.parse('2027-01-01T10:00:00Z');
const hold = (offsetMs) => ({ expiresAt: { toMillis: () => NOW + offsetMs } });
const holds = (n, offsetMs = 60_000) => Array.from({ length: n }, () => hold(offsetMs));

test('the cap is 40', () => {
  assert.equal(CAP, 40);
});

test('40 seats are allowed, 41 are refused', () => {
  assert.equal(cap.wouldExceedHeldSeatCap(0, 40), false);
  assert.equal(cap.wouldExceedHeldSeatCap(0, 41), true);
  assert.equal(cap.wouldExceedHeldSeatCap(39, 1), false);
  assert.equal(cap.wouldExceedHeldSeatCap(40, 1), true);
});

test('expired holds are ignored, live ones counted', () => {
  const mixed = [...holds(30), ...holds(25, -1), hold(0), { expiresAt: null }];
  assert.equal(cap.countActiveHeldSeats(mixed, NOW), 30);
  // 30 live + 10 requested = 40 allowed; the 25 expired holds must not tip it over.
  assert.equal(cap.wouldExceedHeldSeatCap(cap.countActiveHeldSeats(mixed, NOW), 10), false);
});

test('another actor is unaffected: counts are per actor, never pooled', () => {
  const busy = cap.countActiveHeldSeats(holds(40), NOW);
  const other = cap.countActiveHeldSeats([], NOW);
  assert.equal(cap.wouldExceedHeldSeatCap(busy, 1), true);
  assert.equal(cap.wouldExceedHeldSeatCap(other, 1), false);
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

test('route wiring: cap read inside the transaction, uniform 429, before any write', () => {
  const route = readFileSync(path.join(ROOT, 'app/api/tickets/checkout/route.ts'), 'utf8');
  const tx = route.slice(route.indexOf('async function reserveTicket'));
  const capAt = tx.indexOf('wouldExceedHeldSeatCap');
  assert.ok(capAt > tx.indexOf('db.runTransaction'), 'cap check is inside the transaction');
  assert.ok(capAt < tx.indexOf('writeMultiReservationPair('), 'cap check precedes the write');
  assert.match(tx, /status', '==', RESERVED_STATUS\)\.where\(HOLD_IP_FIELD/);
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
  assert.match(builder, /holdBuyerEmail: input\.holdBuyerEmail \?\? firstLineItem\.attendeeEmail/);
});
