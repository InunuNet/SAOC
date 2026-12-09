// Door service worker, account-keyed shell (golden behaviour G1 to G4, G8 to G10): the worker
// serves a stored shell only when its manifest accountKey equals the account marker the page wrote.
// Pure: no server, no browser, no network. Run: node --test contracts/checks/door-shell-account/
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const sw = require('../../../public/door-sw.js');

const ORIGIN = 'https://saoc.example';
const KA = 'a'.repeat(32);
const KB = 'b'.repeat(32);
const DOOR_HTML = `<html><body><div data-door-page="signed-in">STORED-KA-PAGE</div><script src="/_next/static/chunks/main-aaa.js"></script></body></html>`;
const ASSET_PATH = '/_next/static/chunks/main-aaa.js';

function mk(body, { status = 200, type = 'basic', url = ORIGIN, headers = {} } = {}) {
  const response = new Response(body, { status, headers });
  Object.defineProperty(response, 'type', { value: type });
  Object.defineProperty(response, 'redirected', { value: false });
  Object.defineProperty(response, 'url', { value: url });
  const nativeClone = response.clone.bind(response);
  Object.defineProperty(response, 'clone', {
    value: () => {
      const copy = nativeClone();
      for (const [key, value] of Object.entries({ type, redirected: false, url })) {
        Object.defineProperty(copy, key, { value });
      }
      Object.defineProperty(copy, 'clone', { value: response.clone });
      return copy;
    },
  });
  return response;
}

const htmlDoc = () =>
  mk(DOOR_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' }, url: `${ORIGIN}/admin/door` });

class FakeCache {
  constructor() {
    this.entries = new Map();
  }
  async put(key, response) {
    const path = new URL(typeof key === 'string' ? key : key.url, ORIGIN).pathname;
    this.entries.set(path, { body: await response.clone().text(), type: response.headers.get('content-type') });
  }
  async match(key) {
    const path = new URL(typeof key === 'string' ? key : key.url, ORIGIN).pathname;
    const hit = this.entries.get(path);
    return hit ? mk(hit.body, { headers: { 'content-type': hit.type ?? 'text/plain' } }) : undefined;
  }
}

class FakeCacheStorage {
  constructor() {
    this.caches = new Map();
    this.markerReadThrows = false;
    this.onMarkerRead = null;
  }
  async open(name) {
    if (name === sw.ACCOUNT_MARKER_CACHE && this.markerReadThrows) throw new Error('storage refused');
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache());
    return this.caches.get(name);
  }
  async has(name) {
    if (name === sw.ACCOUNT_MARKER_CACHE && this.onMarkerRead) await this.onMarkerRead();
    return this.caches.has(name);
  }
  async delete(name) {
    return this.caches.delete(name);
  }
  async keys() {
    return [...this.caches.keys()];
  }
}

async function writeMarker(cacheStorage, key) {
  const cache = await cacheStorage.open(sw.ACCOUNT_MARKER_CACHE);
  await cache.put(sw.ACCOUNT_KEY, new Response(key));
}

function makeLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(() => fn());
    tail = run.catch(() => undefined);
    return run;
  };
}

function onlineNetwork() {
  return async (input) => {
    const path = new URL(typeof input === 'string' ? input : input.url, ORIGIN).pathname;
    if (path === '/admin/door') return htmlDoc();
    if (path === ASSET_PATH) return mk('console.log(1)', { headers: { 'content-type': 'text/javascript' } });
    return mk('not found', { status: 404 });
  };
}

const offlineNetwork = async () => {
  throw new TypeError('Failed to fetch');
};

function deps(cacheStorage, extra = {}) {
  return {
    cacheStorage,
    fetchFn: onlineNetwork(),
    waitUntil: () => {},
    now: () => 1000,
    origin: ORIGIN,
    withLock: makeLock(),
    request: { url: `${ORIGIN}/admin/door`, method: 'GET', mode: 'navigate', headers: new Headers() },
    ...extra,
  };
}

/** A shell built online while the marker named `key`. */
async function storage_with_shell(key) {
  const cacheStorage = new FakeCacheStorage();
  await writeMarker(cacheStorage, key);
  const built = await sw.buildShell(deps(cacheStorage));
  assert.ok(built.name, 'the build stored a shell');
  return cacheStorage;
}

const navigate = (cacheStorage) =>
  sw.respondToDocument(deps(cacheStorage, { fetchFn: offlineNetwork }));
const fetchAsset = (cacheStorage) =>
  sw.respondToAsset(
    deps(cacheStorage, {
      fetchFn: offlineNetwork,
      request: { url: `${ORIGIN}${ASSET_PATH}`, method: 'GET', mode: 'cors', headers: new Headers() },
    }),
  );

async function assertNoShellServed(cacheStorage) {
  const page = await navigate(cacheStorage);
  assert.equal(page.type, 'error', 'a network error, never the stored page');
  const asset = await fetchAsset(cacheStorage);
  assert.equal(asset.type, 'error', 'the stored files are not served either');
}

test('[G1] same account gets the cached shell offline', async () => {
  const cacheStorage = await storage_with_shell(KA);
  const page = await navigate(cacheStorage);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /STORED-KA-PAGE/);
  const asset = await fetchAsset(cacheStorage);
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), 'console.log(1)');
});

test('[G2] another account marker: the shell of the first account is never served', async () => {
  const cacheStorage = await storage_with_shell(KA);
  await writeMarker(cacheStorage, KB);
  await assertNoShellServed(cacheStorage);
});

test('[G3] no marker (absent cache, empty entry, or unreadable): no shell is served', async () => {
  const absent = await storage_with_shell(KA);
  absent.caches.delete(sw.ACCOUNT_MARKER_CACHE);
  await assertNoShellServed(absent);

  const empty = await storage_with_shell(KA);
  await writeMarker(empty, '');
  await assertNoShellServed(empty);

  // An empty marker must not match an empty accountKey either (empty equals empty is no account).
  const bothEmpty = await storage_with_shell(KA);
  const [shellName] = (await bothEmpty.keys()).filter((n) => n.startsWith(sw.CACHE_PREFIX));
  const shell = await bothEmpty.open(shellName);
  const stored = await (await shell.match(sw.MANIFEST_KEY)).json();
  await shell.put(sw.MANIFEST_KEY, new Response(JSON.stringify({ ...stored, accountKey: '' })));
  await writeMarker(bothEmpty, '');
  assert.deepEqual(await sw.completeShells(bothEmpty), []);
  await assertNoShellServed(bothEmpty);

  const throwing = await storage_with_shell(KA);
  throwing.markerReadThrows = true;
  assert.equal(await sw.readAccountKey(throwing), '');
  await assertNoShellServed(throwing);
});

test('[G4] an old manifest (version 1, no accountKey) or an empty accountKey is never served', async () => {
  for (const mutate of [
    (manifest) => ({ ...manifest, version: 1, accountKey: undefined }),
    (manifest) => ({ ...manifest, accountKey: '' }),
    (manifest) => ({ ...manifest, accountKey: undefined }),
  ]) {
    const cacheStorage = await storage_with_shell(KA);
    const [name] = (await cacheStorage.keys()).filter((n) => n.startsWith(sw.CACHE_PREFIX));
    const cache = await cacheStorage.open(name);
    const manifest = await (await cache.match(sw.MANIFEST_KEY)).json();
    await cache.put(sw.MANIFEST_KEY, new Response(JSON.stringify(mutate(manifest))));
    assert.deepEqual(await sw.completeShells(cacheStorage), []);
    await assertNoShellServed(cacheStorage);
    await sw.pruneCaches(cacheStorage);
    assert.deepEqual((await cacheStorage.keys()).filter((n) => n.startsWith(sw.CACHE_PREFIX)), []);
  }
});

test('[G8] a build in flight when the account marker changes writes no manifest and leaves no cache', async () => {
  const cacheStorage = new FakeCacheStorage();
  await writeMarker(cacheStorage, KA);
  const changing = deps(cacheStorage, {
    fetchFn: async (input) => {
      const response = await onlineNetwork()(input);
      if (new URL(typeof input === 'string' ? input : input.url, ORIGIN).pathname === ASSET_PATH) {
        await writeMarker(cacheStorage, KB); // another account bound while the files download
      }
      return response;
    },
  });
  await assert.rejects(sw.buildShell(changing), /account changed|signed out/);
  assert.deepEqual((await cacheStorage.keys()).filter((n) => n.startsWith(sw.CACHE_PREFIX)), []);
  await assertNoShellServed(cacheStorage);
});

test('[G8] a purge removes the account marker as well as every shell cache', async () => {
  const cacheStorage = await storage_with_shell(KA);
  await sw.purgeShell(cacheStorage, 2000, makeLock());
  assert.equal(cacheStorage.caches.has(sw.ACCOUNT_MARKER_CACHE), false);
  assert.deepEqual((await cacheStorage.keys()).filter((n) => n.startsWith(sw.CACHE_PREFIX)), []);
  await assertNoShellServed(cacheStorage);
});

test('[G9] the marker flips to another account before the sweep runs: nothing is served meanwhile', async () => {
  const cacheStorage = await storage_with_shell(KA);
  // The old shell cache is still present (deletion pending), only the marker moved.
  await writeMarker(cacheStorage, KB);
  const shells = (await cacheStorage.keys()).filter((n) => n.startsWith(sw.CACHE_PREFIX));
  assert.equal(shells.length, 1, 'the old shell has not been deleted yet');
  assert.deepEqual(await sw.completeShells(cacheStorage), []);
  await assertNoShellServed(cacheStorage);
});

test('[G10] without a marker the worker does not build: it resolves skipped and fetches nothing', async () => {
  const cacheStorage = new FakeCacheStorage();
  let fetched = 0;
  const result = await sw.buildShell(
    deps(cacheStorage, {
      fetchFn: async (input) => {
        fetched += 1;
        return onlineNetwork()(input);
      },
    }),
  );
  assert.deepEqual(result, { skipped: 'no-account' });
  assert.equal(fetched, 0);
  assert.deepEqual((await cacheStorage.keys()).filter((n) => n.startsWith(sw.CACHE_PREFIX)), []);
});

test('[G1] a build under a marker records version 2 and that account key in its manifest', async () => {
  const cacheStorage = new FakeCacheStorage();
  await writeMarker(cacheStorage, KA);
  const built = await sw.buildShell(deps(cacheStorage));
  const manifest = await (await (await cacheStorage.open(built.name)).match(sw.MANIFEST_KEY)).json();
  assert.equal(manifest.version, 2);
  assert.equal(manifest.accountKey, KA);
  assert.match(built.name, /^door-shell-v2-[0-9a-f]{8}$/);
});
