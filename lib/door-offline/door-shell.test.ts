import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DOOR_SW_SCOPE, purgeDoorShell, readShellStatus, registerDoorShell } from './door-shell';

interface Fake {
  container: ServiceWorkerContainer;
  unregistered: () => number;
  registerCalls: () => number;
}

function fakeContainer(registerFails: boolean, updateFails = false): Fake {
  let unregisteredCount = 0;
  let registerCount = 0;
  const registration = {
    unregister: async (): Promise<boolean> => {
      unregisteredCount += 1;
      return true;
    },
    update: async (): Promise<void> => {
      if (updateFails) throw new TypeError('script fetch failed');
    },
  };
  // A partial stand-in for the browser object; the page code only calls these two methods.
  const container = {
    register: async (): Promise<unknown> => {
      registerCount += 1;
      if (registerFails) throw new TypeError('script load failed');
      return registration;
    },
    getRegistration: async (scope: string): Promise<unknown> =>
      scope === DOOR_SW_SCOPE ? registration : undefined,
  } as unknown as ServiceWorkerContainer; // test double: only register and getRegistration are used
  return { container, unregistered: () => unregisteredCount, registerCalls: () => registerCount };
}

function fakeCaches(names: string[]): { storage: CacheStorage; names: () => string[] } {
  const live = new Set(names);
  const store = new Map<string, Response>();
  const storage = {
    keys: async (): Promise<string[]> => [...live],
    delete: async (name: string): Promise<boolean> => live.delete(name),
    open: async (name: string): Promise<unknown> => {
      live.add(name);
      return { put: async (key: string, value: Response) => void store.set(key, value) };
    },
  } as unknown as CacheStorage; // test double: only keys, delete and open are used
  return { storage, names: () => [...live] };
}

const status = (code: number) => async (): Promise<Response> => new Response('', { status: code });

test('the script is gone (404) on a later deployment: the worker and its caches are removed', async () => {
  const fake = fakeContainer(true);
  const caches = fakeCaches(['door-shell-v2-aaaa', 'other-cache']);
  const result = await registerDoorShell(fake.container, true, {
    fetchFn: status(404),
    cacheStorage: caches.storage,
    nowMs: 1,
  });
  assert.equal(result, null);
  assert.equal(fake.unregistered(), 1);
  assert.equal(caches.names().some((name) => name.startsWith('door-shell-')), false);
  assert.ok(caches.names().includes('other-cache'));
});

test('offline or a server error does not remove a worker that boots the page offline', async () => {
  for (const probe of [
    async (): Promise<Response> => {
      throw new TypeError('Failed to fetch');
    },
    status(500),
    status(200),
  ]) {
    const fake = fakeContainer(true);
    const caches = fakeCaches(['door-shell-v2-aaaa']);
    await registerDoorShell(fake.container, true, { fetchFn: probe, cacheStorage: caches.storage });
    assert.equal(fake.unregistered(), 0);
    assert.ok(caches.names().includes('door-shell-v2-aaaa'));
  }
});

test('registration disabled (not a production build): any installed worker is removed, none registered', async () => {
  const fake = fakeContainer(false);
  const caches = fakeCaches(['door-shell-v2-aaaa']);
  const result = await registerDoorShell(fake.container, false, { cacheStorage: caches.storage });
  assert.equal(result, null);
  assert.equal(fake.registerCalls(), 0);
  assert.equal(fake.unregistered(), 1);
  assert.equal(caches.names().some((name) => name.startsWith('door-shell-')), false);
});

test('a healthy registration is left alone', async () => {
  const fake = fakeContainer(false);
  const caches = fakeCaches(['door-shell-v2-aaaa']);
  await registerDoorShell(fake.container, true, { fetchFn: status(200), cacheStorage: caches.storage });
  assert.equal(fake.registerCalls(), 1);
  assert.equal(fake.unregistered(), 0);
  assert.ok(caches.names().includes('door-shell-v2-aaaa'));
});

interface FakeEntryCache {
  match: (key: string) => Promise<Response | undefined>;
}

function cacheWith(entries: Record<string, string>): FakeEntryCache {
  return {
    match: async (key: string) => (key in entries ? new Response(entries[key]) : undefined),
  };
}

test('status reads only the current cache: files in a half-built cache do not make it complete', async () => {
  const manifest = JSON.stringify({ version: 2, builtAt: 5, generation: 1, purgeGen: 0, accountKey: 'KA', assets: ['/_next/static/a.js'] });
  const caches: Record<string, FakeEntryCache> = {
    'door-account-marker': cacheWith({ '/door-account-marker': 'KA' }),
    // the current, complete cache lacks the script the manifest lists
    'door-shell-v2-new': cacheWith({ '/door-shell-manifest': manifest, '/admin/door': '<html>' }),
    // a half-built cache (no manifest) that does hold that script
    'door-shell-v2-half': cacheWith({ '/_next/static/a.js': 'x' }),
  };
  // test double: only keys, open and match are used, and match here is per cache on purpose
  const storage = {
    keys: async (): Promise<string[]> => Object.keys(caches),
    open: async (name: string): Promise<unknown> => caches[name],
    match: async (key: string): Promise<Response | undefined> => {
      for (const cache of Object.values(caches)) {
        const hit = await cache.match(key);
        if (hit !== undefined) return hit;
      }
      return undefined;
    },
  } as unknown as CacheStorage;
  const container = {
    getRegistration: async (): Promise<unknown> => ({ active: { state: 'activated' } }),
  } as unknown as ServiceWorkerContainer; // test double: only getRegistration is used
  const result = await readShellStatus({ container, cacheStorage: storage, loadedPaths: [] });
  assert.equal(result.shellComplete, false);
  assert.deepEqual(result.missing, ['/_next/static/a.js']);
});

test('an installed worker whose script is now 404: unregistered and purged without relying on register()', async () => {
  const fake = fakeContainer(false); // register() resolves with the existing registration
  const caches = fakeCaches(['door-shell-v2-aaaa']);
  const result = await registerDoorShell(fake.container, true, {
    fetchFn: status(404),
    cacheStorage: caches.storage,
    nowMs: 1,
  });
  assert.equal(result, null);
  assert.equal(fake.registerCalls(), 0);
  assert.equal(fake.unregistered(), 1);
  assert.equal(caches.names().some((name) => name.startsWith('door-shell-')), false);
  const gone410 = fakeContainer(false);
  await registerDoorShell(gone410.container, true, { fetchFn: status(410), cacheStorage: caches.storage });
  assert.equal(gone410.unregistered(), 1);
});

test('update() rejecting after a healthy probe re-probes: gone removes the worker, offline leaves it', async () => {
  let calls = 0;
  const goneSecond = async (): Promise<Response> => new Response('', { status: ++calls === 1 ? 200 : 404 });
  const fake = fakeContainer(false, true);
  const caches = fakeCaches(['door-shell-v2-aaaa']);
  const result = await registerDoorShell(fake.container, true, { fetchFn: goneSecond, cacheStorage: caches.storage });
  assert.equal(result, null);
  assert.equal(fake.unregistered(), 1);
  let n = 0;
  const offlineSecond = async (): Promise<Response> => {
    if (++n === 1) return new Response('', { status: 200 });
    throw new TypeError('Failed to fetch');
  };
  const kept = fakeContainer(false, true);
  const stays = await registerDoorShell(kept.container, true, { fetchFn: offlineSecond, cacheStorage: caches.storage });
  assert.notEqual(stays, null);
  assert.equal(kept.unregistered(), 0);
});

test('sign-out does not wait for a lock held by a stalled build beyond the bound', async () => {
  const caches = fakeCaches(['door-shell-v2-aaaa']);
  const stuck = { request: () => new Promise(() => {}) } as unknown as Pick<LockManager, 'request'>; // test double: the lock never frees
  const started = Date.now();
  await purgeDoorShell(caches.storage, 5, stuck, 80);
  assert.ok(Date.now() - started < 1000);
  assert.ok(caches.names().includes('door-shell-v2-aaaa'), 'deletion is still pending in the background');
  assert.ok(caches.names().includes('door-purge-marker'), 'but the epoch is already written');
});
