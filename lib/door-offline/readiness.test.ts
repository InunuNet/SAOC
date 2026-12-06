import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DoorState } from './controller';
import type { ShellStatus } from './door-shell';
import { evaluateDoorReadiness, type ListMeta } from './readiness';

const NOW = Date.parse('2027-09-23T08:00:00Z');
const UID = 'staff-1';

const SHELL: ShellStatus = { workerActive: true, shellComplete: true, missing: [] };
const META: ListMeta = {
  uid: UID,
  complete: true,
  pending: 0,
  grantExpiresAt: '2027-09-26T20:00:00Z',
  clockOffsetMs: 0,
  listDay: '2027-09-23',
};
const STATE: DoorState = {
  mode: 'online',
  queued: 0,
  lastSyncAt: '2027-09-23T07:55:00Z',
  grantExpiresAt: META.grantExpiresAt,
  listReady: true,
  storageFailure: null,
  notPersistent: false,
  signInNeeded: false,
  clockWarning: false,
  offlineOff: false,
};

function evaluate(over: {
  shell?: ShellStatus;
  meta?: ListMeta | null;
  state?: Partial<DoorState>;
  queued?: number;
  nowMs?: number;
}) {
  return evaluateDoorReadiness({
    shell: over.shell ?? SHELL,
    meta: over.meta === undefined ? META : over.meta,
    sessionUid: UID,
    state: { ...STATE, ...over.state },
    queued: over.queued ?? 0,
    nowMs: over.nowMs ?? NOW,
  });
}

test('ready only when every check passes', () => {
  const result = evaluate({});
  assert.equal(result.ready, true);
  assert.deepEqual(Object.values(result).every(Boolean), true);
});

test('each missing piece alone makes the phone not ready', () => {
  const cases: Array<[string, ReturnType<typeof evaluate>]> = [
    ['no worker', evaluate({ shell: { ...SHELL, workerActive: false } })],
    ['page not stored', evaluate({ shell: { ...SHELL, shellComplete: false } })],
    ['no list', evaluate({ meta: null })],
    ['another account', evaluate({ meta: { ...META, uid: 'someone-else' } })],
    ['list incomplete', evaluate({ meta: { ...META, complete: false } })],
    ['pages still pending', evaluate({ meta: { ...META, pending: 2 } })],
    ['grant expired', evaluate({ nowMs: Date.parse('2027-09-27T00:00:00Z') })],
    ['clock warning', evaluate({ state: { clockWarning: true } })],
    ['sign-in owed', evaluate({ state: { signInNeeded: true } })],
    ['not persistent', evaluate({ state: { notPersistent: true } })],
    ['storage failure', evaluate({ state: { storageFailure: 'quota' } })],
    ['unsent scans', evaluate({ queued: 1 })],
  ];
  for (const [label, result] of cases) assert.equal(result.ready, false, label);
});

test('the grant is judged on the server clock, not the phone clock', () => {
  const lateByAnHour = evaluate({
    meta: { ...META, clockOffsetMs: -60 * 60 * 1000, listDay: '2027-09-26' },
    nowMs: Date.parse('2027-09-26T20:30:00Z'),
  });
  assert.equal(lateByAnHour.listCurrent, true);
});

test('a list of another show day is not current (the scanner would refuse it)', () => {
  const nextDay = evaluate({ nowMs: Date.parse('2027-09-24T08:00:00Z') });
  assert.equal(nextDay.listComplete, true);
  assert.equal(nextDay.listCurrent, false);
  assert.equal(nextDay.ready, false);
});

test('the list day is judged on the scanner clock, SAST day and server offset', () => {
  // 22:30 UTC on the 23rd is already the 24th in SAST (+2).
  assert.equal(evaluate({ nowMs: Date.parse('2027-09-23T22:30:00Z') }).listCurrent, false);
  // A phone an hour ahead of the server is still on the 23rd by the server clock.
  const ahead = evaluate({
    meta: { ...META, clockOffsetMs: -60 * 60 * 1000 },
    nowMs: Date.parse('2027-09-23T22:30:00Z'),
  });
  assert.equal(ahead.listCurrent, true);
});

test('offline decisions switched off for the day: not current, not ready', () => {
  const off = evaluate({ state: { offlineOff: true } });
  assert.equal(off.listCurrent, false);
  assert.equal(off.ready, false);
});
