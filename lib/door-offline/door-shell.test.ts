import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DOOR_SW_SCOPE, registerDoorShell } from './door-shell';

interface Fake {
  container: ServiceWorkerContainer;
  unregistered: () => number;
  registerCalls: () => number;
}

function fakeContainer(registerFails: boolean): Fake {
  let unregisteredCount = 0;
  let registerCount = 0;
  const registration = {
    unregister: async (): Promise<boolean> => {
      unregisteredCount += 1;
      return true;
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
  const caches = fakeCaches(['door-shell-v1-aaaa', 'other-cache']);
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
    const caches = fakeCaches(['door-shell-v1-aaaa']);
    await registerDoorShell(fake.container, true, { fetchFn: probe, cacheStorage: caches.storage });
    assert.equal(fake.unregistered(), 0);
    assert.ok(caches.names().includes('door-shell-v1-aaaa'));
  }
});

test('registration disabled (not a production build): any installed worker is removed, none registered', async () => {
  const fake = fakeContainer(false);
  const caches = fakeCaches(['door-shell-v1-aaaa']);
  const result = await registerDoorShell(fake.container, false, { cacheStorage: caches.storage });
  assert.equal(result, null);
  assert.equal(fake.registerCalls(), 0);
  assert.equal(fake.unregistered(), 1);
  assert.equal(caches.names().some((name) => name.startsWith('door-shell-')), false);
});

test('a healthy registration is left alone', async () => {
  const fake = fakeContainer(false);
  const caches = fakeCaches(['door-shell-v1-aaaa']);
  await registerDoorShell(fake.container, true, { fetchFn: status(200), cacheStorage: caches.storage });
  assert.equal(fake.registerCalls(), 1);
  assert.equal(fake.unregistered(), 0);
  assert.ok(caches.names().includes('door-shell-v1-aaaa'));
});
