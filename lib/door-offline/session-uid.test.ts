import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveSessionUid, type SessionUidDeps } from './session-uid';

function deps(fetchFn: SessionUidDeps['fetchFn'], stored: string | null = 'stored-uid'): SessionUidDeps {
  return { fetchFn, readStoredMeta: async () => (stored === null ? null : { uid: stored }) };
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
