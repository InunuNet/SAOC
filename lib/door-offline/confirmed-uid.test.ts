// TSX_TSCONFIG_PATH=$PWD/tsconfig.json pnpm exec tsx --test lib/door-offline/confirmed-uid.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONFIRMED_UID_KEY,
  readConfirmedEpoch,
  readConfirmedUid,
  writeConfirmedUid,
} from './confirmed-uid';
import { resolveSessionUid, type SessionUidDeps } from './session-uid';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  };
}

const offlineFetch: SessionUidDeps['fetchFn'] = async () => {
  throw new TypeError('Failed to fetch');
};

function depsOver(persisted: Storage, stored: string | null): SessionUidDeps {
  return {
    fetchFn: offlineFetch,
    readStoredMeta: async () => (stored === null ? null : { uid: stored }),
    readConfirmedUid: () => readConfirmedUid(persisted),
    writeConfirmedUid: (uid) => writeConfirmedUid(uid, persisted),
    readEpoch: () => readConfirmedEpoch(persisted),
  };
}

test('tab kill: a fresh sessionStorage does not lose the confirmed uid, offline reopen still binds', async () => {
  const persisted = memoryStorage(); // localStorage: survives the tab
  let session = memoryStorage(); // sessionStorage: belongs to the tab
  const online: SessionUidDeps = {
    ...depsOver(persisted, 'u1'),
    fetchFn: async () => new Response(JSON.stringify({ uid: 'u1' }), { status: 200 }),
  };
  assert.equal(await resolveSessionUid(online), 'u1');
  session = memoryStorage(); // the tab is killed and reopened
  assert.equal(session.length, 0);
  assert.equal(await resolveSessionUid(depsOver(persisted, 'u1')), 'u1');
});

test('the persisted uid is adopted only when the stored list names the same account', async () => {
  const persisted = memoryStorage();
  writeConfirmedUid('u1', persisted);
  assert.equal(await resolveSessionUid(depsOver(persisted, 'u2')), null);
  assert.equal(await resolveSessionUid(depsOver(persisted, null)), null);
});

test('a 401 or 403 clears the persisted uid; clearing at sign-in or sign-out removes it', async () => {
  for (const status of [401, 403]) {
    const persisted = memoryStorage();
    writeConfirmedUid('u1', persisted);
    const refused = { ...depsOver(persisted, 'u1'), fetchFn: async () => new Response('{}', { status }) };
    assert.equal(await resolveSessionUid(refused), null);
    assert.equal(persisted.getItem(CONFIRMED_UID_KEY), null, String(status));
  }
  const persisted = memoryStorage();
  writeConfirmedUid('u1', persisted);
  writeConfirmedUid(null, persisted);
  assert.equal(await resolveSessionUid(depsOver(persisted, 'u1')), null);
});

test('blocked storage reads as nothing confirmed and never throws', () => {
  const blocked = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(readConfirmedUid(blocked), null);
  assert.doesNotThrow(() => writeConfirmedUid('u1', blocked));
  assert.doesNotThrow(() => writeConfirmedUid(null, blocked));
});

test('same-tab handover: A online, A expires to login, B signs in, session fails: A is not adopted', async () => {
  const persisted = memoryStorage();
  const online = {
    ...depsOver(persisted, 'uid-a'),
    fetchFn: async () => new Response(JSON.stringify({ uid: 'uid-a' }), { status: 200 }),
  };
  assert.equal(await resolveSessionUid(online), 'uid-a');
  writeConfirmedUid(null, persisted); // the login page mounts after the server redirect
  writeConfirmedUid(null, persisted); // B's sign-in (mintSession)
  assert.equal(await resolveSessionUid(depsOver(persisted, 'uid-a')), null); // network down
  const busy = { ...depsOver(persisted, 'uid-a'), fetchFn: async () => new Response('{}', { status: 503 }) };
  assert.equal(await resolveSessionUid(busy), null); // 5xx
});

test('race: a slow answer for A that lands after B signed in writes nothing and is not used', async () => {
  const persisted = memoryStorage();
  let release: (response: Response) => void = () => undefined;
  const slow: SessionUidDeps = {
    ...depsOver(persisted, 'uid-a'),
    fetchFn: () => new Promise<Response>((resolve) => (release = resolve)),
  };
  const pending = resolveSessionUid(slow); // A's door tab, response body held back
  writeConfirmedUid(null, persisted); // B signs in from another tab: clears and bumps the epoch
  release(new Response(JSON.stringify({ uid: 'uid-a' }), { status: 200 }));
  assert.equal(await pending, null);
  assert.equal(persisted.getItem(CONFIRMED_UID_KEY), null);
  // B opens the door offline before any B answer: A's retained list is not adopted
  assert.equal(await resolveSessionUid(depsOver(persisted, 'uid-a')), null);
});

test('the epoch counts clears only; a write of a uid leaves it alone', () => {
  const persisted = memoryStorage();
  assert.equal(readConfirmedEpoch(persisted), 0);
  writeConfirmedUid('u1', persisted);
  assert.equal(readConfirmedEpoch(persisted), 0);
  writeConfirmedUid(null, persisted);
  writeConfirmedUid(null, persisted);
  assert.equal(readConfirmedEpoch(persisted), 2);
  persisted.setItem('door-confirmed-epoch', 'garbage');
  assert.equal(readConfirmedEpoch(persisted), 0);
});

test('wiring: the hook uses the persisted store; sign-in and sign-out clear it', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (path: string): string => readFileSync(path, 'utf8');
  assert.match(read('components/admin/useSessionUid.ts'), /from '@\/lib\/door-offline\/confirmed-uid'/);
  assert.doesNotMatch(read('components/admin/useSessionUid.ts'), /sessionStorage/);
  assert.match(read('components/admin/useAdminSignOut.ts'), /writeConfirmedUid\(null\)/);
  assert.match(read('app/admin/login/page.tsx'), /useEffect\(\(\) => \{\s*writeConfirmedUid\(null\);[\s\S]*?void purgeDoorShell\(/);
  assert.match(read('lib/door-offline/sign-out.ts'), /stopAllDoorControllers\(\);\s*writeConfirmedUid\(null\)/);
  assert.match(read('app/admin/login/page.tsx'), /async function mintSession[^{]*\{\s*writeConfirmedUid\(null\)/);
});
