// Page side of the account-keyed door shell (golden behaviour G2, G3, G8, G10, hash shape and the
// constants shared with public/door-sw.js).
//   pnpm exec tsx --test lib/door-offline/shell-account.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  ACCOUNT_MARKER_CACHE,
  ACCOUNT_MARKER_KEY,
  PURGE_MARKER_CACHE,
  PURGE_MARKER_KEY,
  SHELL_CACHE_PREFIX,
  SHELL_MANIFEST_KEY,
  SHELL_MANIFEST_VERSION,
  readAccountMarker,
  readShellStatus,
} from './door-shell';
import { accountKeyOf, bindShellAccount, type BindDeps } from './shell-account';

const KA = 'a'.repeat(32);
const SHELL = `${SHELL_CACHE_PREFIX}v2-aaaa`;
const NO_LOCKS = undefined;

class FakeEntries {
  readonly entries = new Map<string, string>();
  async put(key: string, response: Response): Promise<void> {
    this.entries.set(key, await response.text());
  }
  async match(key: string): Promise<Response | undefined> {
    const hit = this.entries.get(key);
    return hit === undefined ? undefined : new Response(hit);
  }
}

function fakeStorage(): { storage: CacheStorage; caches: Map<string, FakeEntries> } {
  const caches = new Map<string, FakeEntries>();
  const storage = {
    keys: async (): Promise<string[]> => [...caches.keys()],
    has: async (name: string): Promise<boolean> => caches.has(name),
    delete: async (name: string): Promise<boolean> => caches.delete(name),
    open: async (name: string): Promise<FakeEntries> => {
      const existing = caches.get(name) ?? new FakeEntries();
      caches.set(name, existing);
      return existing;
    },
  } as unknown as CacheStorage; // test double: only keys, has, delete and open are used
  return { storage, caches };
}

async function seedShell(caches: Map<string, FakeEntries>, accountKey: string, marker: string | null) {
  const shell = new FakeEntries();
  shell.entries.set(
    SHELL_MANIFEST_KEY,
    JSON.stringify({
      version: SHELL_MANIFEST_VERSION,
      builtAt: 1,
      generation: 1,
      purgeGen: 0,
      accountKey,
      assets: [],
    }),
  );
  shell.entries.set('/admin/door', '<html>');
  caches.set(SHELL, shell);
  if (marker !== null) {
    const cache = new FakeEntries();
    cache.entries.set(ACCOUNT_MARKER_KEY, marker);
    caches.set(ACCOUNT_MARKER_CACHE, cache);
  }
}

function bindDeps(storage: CacheStorage, uid: string, over: Partial<BindDeps> = {}) {
  const notified = { count: 0 };
  const deps: BindDeps = {
    cacheStorage: storage,
    uid,
    nowMs: 5,
    subtle: crypto.subtle,
    stillCurrent: () => true,
    locks: NO_LOCKS,
    notifyWorker: () => {
      notified.count += 1;
    },
    ...over,
  };
  return { deps, notified };
}

const container = {
  getRegistration: async (): Promise<unknown> => ({ active: { state: 'activated' } }),
} as unknown as ServiceWorkerContainer; // test double: only getRegistration is used

const status = (storage: CacheStorage) =>
  readShellStatus({ container, cacheStorage: storage, loadedPaths: [] });

test('[G10] the account key is 32 lowercase hex characters, deterministic, and never holds the uid', async () => {
  const key = await accountKeyOf('uid-123', crypto.subtle);
  assert.match(key ?? '', /^[0-9a-f]{32}$/);
  assert.equal(await accountKeyOf('uid-123', crypto.subtle), key);
  assert.notEqual(await accountKeyOf('uid-124', crypto.subtle), key);
  assert.equal(key?.includes('uid'), false);
  assert.equal(key?.includes('123'), false);
});

test('[G10] without crypto.subtle the bind purges, writes no marker and reports unbound', async () => {
  const { storage, caches } = fakeStorage();
  await seedShell(caches, KA, KA);
  const { deps, notified } = bindDeps(storage, 'uid-b', { subtle: undefined });
  assert.equal(await bindShellAccount(deps), 'unbound');
  assert.equal(caches.has(ACCOUNT_MARKER_CACHE), false);
  assert.equal(caches.has(SHELL), false);
  assert.equal(caches.has(PURGE_MARKER_CACHE), true, 'the purge epoch was written');
  assert.equal(notified.count, 0);
  assert.equal(await readAccountMarker(storage), '');
});

test('[G10] a digest that throws is the same as no crypto: unbound, purged', async () => {
  const { storage, caches } = fakeStorage();
  await seedShell(caches, KA, KA);
  const broken = { digest: async (): Promise<ArrayBuffer> => { throw new Error('no'); } };
  const { deps } = bindDeps(storage, 'uid-b', { subtle: broken });
  assert.equal(await bindShellAccount(deps), 'unbound');
  assert.equal(caches.has(SHELL), false);
});

test('[G8] another account: purge, the new marker, one rebuild message', async () => {
  const { storage, caches } = fakeStorage();
  const keyB = await accountKeyOf('uid-b', crypto.subtle);
  await seedShell(caches, KA, KA);
  const { deps, notified } = bindDeps(storage, 'uid-b');
  assert.equal(await bindShellAccount(deps), 'rebound');
  assert.equal(caches.has(SHELL), false, 'the KA shell is deleted');
  assert.equal(await readAccountMarker(storage), keyB);
  assert.equal(notified.count, 1);
  const epoch = await caches.get(PURGE_MARKER_CACHE)?.match(PURGE_MARKER_KEY);
  assert.match(await (epoch as Response).text(), /^1-5-/, 'the purge epoch moved');
});

test('[G8] the same account again: unchanged, no purge, no message', async () => {
  const { storage, caches } = fakeStorage();
  const keyB = (await accountKeyOf('uid-b', crypto.subtle)) as string; // computed above in this file
  await seedShell(caches, keyB, keyB);
  const { deps, notified } = bindDeps(storage, 'uid-b');
  assert.equal(await bindShellAccount(deps), 'unchanged');
  assert.equal(caches.has(SHELL), true);
  assert.equal(caches.has(PURGE_MARKER_CACHE), false);
  assert.equal(notified.count, 0);
});

test('[G8] an answer that is no longer current neither purges nor binds', async () => {
  const { storage, caches } = fakeStorage();
  await seedShell(caches, KA, KA);
  const { deps, notified } = bindDeps(storage, 'uid-b', { stillCurrent: () => false });
  assert.equal(await bindShellAccount(deps), 'unbound');
  assert.equal(caches.has(SHELL), true);
  assert.equal(await readAccountMarker(storage), KA);
  assert.equal(notified.count, 0);
});

test('[G8] a sign-in that lands during the purge writes no marker', async () => {
  const { storage, caches } = fakeStorage();
  await seedShell(caches, KA, KA);
  let calls = 0;
  const { deps, notified } = bindDeps(storage, 'uid-b', { stillCurrent: () => (calls += 1) === 1 });
  assert.equal(await bindShellAccount(deps), 'unbound');
  assert.equal(await readAccountMarker(storage), '');
  assert.equal(notified.count, 0);
});

test('[G2] the page does not call a shell of another account ready', async () => {
  const { storage, caches } = fakeStorage();
  await seedShell(caches, KA, 'b'.repeat(32));
  const result = await status(storage);
  assert.equal(result.shellComplete, false);
  const own = fakeStorage();
  await seedShell(own.caches, KA, KA);
  assert.equal((await status(own.storage)).shellComplete, true);
});

test('[G3] the page does not call a shell ready when there is no marker or it is empty', async () => {
  const none = fakeStorage();
  await seedShell(none.caches, KA, null);
  assert.equal((await status(none.storage)).shellComplete, false);
  const empty = fakeStorage();
  await seedShell(empty.caches, KA, '');
  assert.equal((await status(empty.storage)).shellComplete, false);
});

test('[G10] the constants the page and the worker share are identical in both files', () => {
  const source = readFileSync(new URL('../../public/door-sw.js', import.meta.url), 'utf8');
  const constant = (name: string): string => {
    const match = new RegExp(`const ${name} = ([^;]+);`).exec(source);
    assert.ok(match, `${name} is declared in door-sw.js`);
    return (match as RegExpExecArray)[1].trim();
  };
  assert.equal(constant('ACCOUNT_MARKER_CACHE'), `'${ACCOUNT_MARKER_CACHE}'`);
  assert.equal(constant('ACCOUNT_KEY'), `'${ACCOUNT_MARKER_KEY}'`);
  assert.equal(constant('CACHE_PREFIX'), `'${SHELL_CACHE_PREFIX}'`);
  assert.equal(constant('MANIFEST_VERSION'), String(SHELL_MANIFEST_VERSION));
});
