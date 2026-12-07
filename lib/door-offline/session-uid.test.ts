// Run from the worktree root so the tests load that worktree's own tsconfig:
//   TSX_TSCONFIG_PATH=$PWD/tsconfig.json pnpm exec tsx --test lib/door-offline/session-uid.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveSessionUid, type SessionUidDeps } from './session-uid';

function deps(
  fetchFn: SessionUidDeps['fetchFn'],
  stored: string | null = 'stored-uid',
  confirmed: string | null = 'stored-uid',
): SessionUidDeps {
  let memo = confirmed;
  return {
    fetchFn,
    readStoredMeta: async () => (stored === null ? null : { uid: stored }),
    readConfirmedUid: () => memo,
    readEpoch: () => 0,
    writeConfirmedUid: (uid) => {
      memo = uid;
    },
  };
}

const reply = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('online: the server names the uid', async () => {
  assert.equal(await resolveSessionUid(deps(reply(200, { uid: 'u1' }))), 'u1');
});

test('no network: the uid of the stored list is used', async () => {
  const offline = deps(async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(await resolveSessionUid(offline), 'stored-uid');
});

test('a server error falls back to the stored list', async () => {
  assert.equal(await resolveSessionUid(deps(reply(503, {}))), 'stored-uid');
});

test('signed out (401, 403) never falls back to the stored list', async () => {
  assert.equal(await resolveSessionUid(deps(reply(401, { error: 'Unauthorized' }))), null);
  assert.equal(await resolveSessionUid(deps(reply(403, { error: 'Forbidden' }))), null);
});

test('no network and no stored list: no uid, the page stays online-only', async () => {
  const none = deps(async () => {
    throw new TypeError('Failed to fetch');
  }, null);
  assert.equal(await resolveSessionUid(none), null);
});

test('a malformed answer gives no uid', async () => {
  assert.equal(await resolveSessionUid(deps(reply(200, { uid: 5 }))), null);
  assert.equal(await resolveSessionUid(deps(reply(200, {}))), null);
});

test('regression: a leftover list of another account is not adopted when the session route fails', async () => {
  const down = async () => {
    throw new TypeError('Failed to fetch');
  };
  // B signed in earlier this session (confirmed b); the phone still holds A's list
  assert.equal(await resolveSessionUid(deps(down, 'uid-a', 'uid-b')), null);
  assert.equal(await resolveSessionUid(deps(reply(503, {}), 'uid-a', 'uid-b')), null);
  // never confirmed in this browser session: nothing is trusted
  assert.equal(await resolveSessionUid(deps(down, 'uid-a', null)), null);
});

test('a 200 confirms the uid and a later outage then matches the stored list', async () => {
  const d = deps(reply(200, { uid: 'uid-a' }), 'uid-a', null);
  assert.equal(await resolveSessionUid(d), 'uid-a');
  const down = { ...d, fetchFn: async () => Promise.reject(new TypeError('Failed to fetch')) };
  assert.equal(await resolveSessionUid(down), 'uid-a');
});

test('signed out (401) forgets the confirmed uid', async () => {
  const d = deps(reply(401, {}), 'uid-a', 'uid-a');
  assert.equal(await resolveSessionUid(d), null);
  assert.equal(d.readConfirmedUid(), null);
});
