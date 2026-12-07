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

// An epoch that moves when the test says so; the writes show what the resolver did.
function epochDeps(
  fetchFn: SessionUidDeps['fetchFn'],
  readStoredMeta: SessionUidDeps['readStoredMeta'],
): { deps: SessionUidDeps; bump: () => void; writes: Array<string | null> } {
  let epoch = 0;
  const writes: Array<string | null> = [];
  return {
    bump: () => {
      epoch += 1;
    },
    writes,
    deps: {
      fetchFn,
      readStoredMeta,
      readConfirmedUid: () => 'A',
      readEpoch: () => epoch,
      writeConfirmedUid: (uid) => {
        writes.push(uid);
      },
    },
  };
}

test('race: the network-failure fallback returns nothing when B signed in during the stored read', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ctx = epochDeps(
    async () => {
      throw new TypeError('Failed to fetch');
    },
    async () => {
      await gate;
      return { uid: 'A' };
    },
  );
  const pending = resolveSessionUid(ctx.deps);
  ctx.bump(); // B signs in from another tab while the stored list is being read
  release();
  assert.equal(await pending, null);
});

test('race: a delayed 401 of an earlier session does not clear the uid B confirmed', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ctx = epochDeps(
    async () => {
      await gate;
      return new Response('{}', { status: 401 });
    },
    async () => null,
  );
  const pending = resolveSessionUid(ctx.deps);
  ctx.bump(); // B signed in and confirmed its uid after this request began
  release();
  assert.equal(await pending, null);
  assert.deepEqual(ctx.writes, []);
});

test('a 401 in the same session still clears the confirmed uid', async () => {
  const ctx = epochDeps(async () => new Response('{}', { status: 401 }), async () => null);
  assert.equal(await resolveSessionUid(ctx.deps), null);
  assert.deepEqual(ctx.writes, [null]);
});
