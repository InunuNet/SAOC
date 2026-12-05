// Regression test: a ticket scanned in at the door ('checked-in') keeps its capacity seat. Before
// the fix, lib/data/tickets.ts counted only 'reserved' and 'paid', so every door scan handed its
// seat back and a sold-out type or day reopened during the show (launch-day E2E, 29 Nov 2026).
// Drives the real lib/data/tickets.ts against an in-memory Firestore fake: no emulator, no network.
//   node --test scripts/checks/regressions/capacity-counts-checked-in.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FILE = 'lib/data/tickets.ts';
const HOLD_MS = 30 * 60 * 1000;
const SHOW = 'show-1';

class Timestamp {
  constructor(ms) { this.ms = ms; }
  static fromMillis(ms) { return new Timestamp(ms); }
  static now() { return new Timestamp(Date.now()); }
  toMillis() { return this.ms; }
}

const docs = [];
const queryLog = [];
function query(filters) {
  return {
    where: (field, op, value) => {
      assert.equal(op, '==', 'only equality filters (no new composite index)');
      return query([...filters, [field, value]]);
    },
    get: async () => {
      queryLog.push(filters.map(([field, value]) => `${field}=${value}`).join('&'));
      const matches = docs.filter((doc) => filters.every(([field, value]) => doc[field] === value));
      return { docs: matches.map((doc) => ({ data: () => doc })) };
    },
  };
}
const db = { collection: (name) => { assert.equal(name, 'tickets'); return query([]); } };

// Pure (stamp and environment rules, no I/O, no imports), so the real module is loaded, not stubbed.
function loadPureDeployEnv() {
  const pure = ts.transpileModule(readFileSync(path.join(ROOT, 'lib/deploy-env.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  vm.runInNewContext(
    pure,
    { module: mod, exports: mod.exports, URL, Object, Set, Map, String, Array, Number, Math },
    { filename: 'lib/deploy-env.ts', timeout: 5000 },
  );
  return mod.exports;
}

function loadTickets() {
  const stubs = {
    '../deploy-env.ts': loadPureDeployEnv(),
    'firebase-admin/firestore': { getFirestore: () => db, Timestamp },
    '../firebase-admin.ts': { initAdmin: () => ({}) },
  };
  const source = readFileSync(path.join(ROOT, FILE), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  const require = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `unexpected import ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(code, { module: loaded, exports: loaded.exports, require, Date }, { filename: FILE });
  return loaded.exports;
}

// Real positions keep the expiresAt their reservation was written with, long past, after payment
// and check-in: only a 'reserved' hold may lapse.
const now = Date.now();
const lapsed = Timestamp.fromMillis(now - 3 * 24 * 60 * 60 * 1000);
const live = Timestamp.fromMillis(now + HOLD_MS);
const justLapsed = Timestamp.fromMillis(now - 60 * 1000);
docs.push(
  { showId: SHOW, ticketType: 'vip', status: 'paid', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'vip', status: 'checked-in', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'vip', status: 'checked-in', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'vip', status: 'reserved', expiresAt: live },
  { showId: SHOW, ticketType: 'vip', status: 'reserved', expiresAt: justLapsed },
  { showId: SHOW, ticketType: 'vip', status: 'reserved' },
  { showId: SHOW, ticketType: 'vip', status: 'refunded', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'vip', status: 'cancelled', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'vip', status: 'paid', gateway: 'comp' },
  { showId: SHOW, ticketType: 'day-visitor', status: 'checked-in', chosenDay: '2027-09-24', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'day-visitor', status: 'paid', chosenDay: '2027-09-24', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'day-visitor', status: 'checked-in', chosenDay: '2027-09-25', expiresAt: lapsed },
  { showId: SHOW, ticketType: 'day-visitor', status: 'checked-in', expiresAt: lapsed },
  { showId: 'other-show', ticketType: 'vip', status: 'checked-in', expiresAt: lapsed },
);

// vip: paid, 2 checked-in, live hold, undated hold (fails closed), comp = 6.
const EXPECT_PLAIN = { vip: 6, 'day-visitor': 4 };
const EXPECT_DAY = { vip: 6, 'day-visitor::2027-09-24': 2, 'day-visitor::2027-09-25': 1, 'day-visitor': 1 };
const { getSoldCountsByTicketType, getSoldCountsByTicketTypeAndDay } = loadTickets();

test('plain counter: checked-in keeps its seat; refunded, cancelled and lapsed holds do not', async () => {
  queryLog.length = 0;
  assert.deepEqual({ ...(await getSoldCountsByTicketType(SHOW)) }, EXPECT_PLAIN);
  assert.equal(new Set(queryLog).size, queryLog.length, 'no status queried twice');
});

test('per-day counter: a checked-in day ticket keeps its day seat', async () => {
  assert.deepEqual({ ...(await getSoldCountsByTicketTypeAndDay(SHOW, new Set(['day-visitor']))) }, EXPECT_DAY);
});

test('checkout transaction path: same counts through the transaction', async () => {
  const transaction = { get: async (q) => q.get() };
  assert.deepEqual({ ...(await getSoldCountsByTicketType(SHOW, transaction)) }, EXPECT_PLAIN);
  const byDay = await getSoldCountsByTicketTypeAndDay(SHOW, new Set(['day-visitor']), transaction);
  assert.deepEqual({ ...byDay }, EXPECT_DAY);
});
