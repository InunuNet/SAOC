// Door service worker (offline door plan F8): the fetch decision for a table of requests, the
// cache lifecycle (all or nothing, versioned, pruned, purged), and the rules for what is stored.
// Pure: no server, no browser, no network. Run: node --test contracts/checks/door-service-worker/
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const sw = require('../../../public/door-sw.js');

const ORIGIN = 'https://saoc.example';
const DOOR_HTML = `<html><body><div data-door-page="signed-in"></div><script src="/_next/static/chunks/main-aaa.js"></script>
<link rel="stylesheet" href="/_next/static/css/app-bbb.css">
<script>self.__next_f.push([1,"1:I[1,[\\"static/chunks/lazy-ccc.js\\"],\\"default\\"]"])</script></body></html>`;
const CSS = '@font-face{src:url(../media/font-ddd.woff2)}';
const ASSETS = {
  '/_next/static/chunks/main-aaa.js': ['text/javascript', 'console.log(1)'],
  '/_next/static/css/app-bbb.css': ['text/css', CSS],
  '/_next/static/chunks/lazy-ccc.js': ['text/javascript', 'console.log(2)'],
  '/_next/static/media/font-ddd.woff2': ['font/woff2', 'font'],
};

function mk(body, { status = 200, type = 'basic', redirected = false, url = ORIGIN, headers = {} } = {}) {
  const response = new Response(body, { status: status === 0 ? 200 : status, headers });
  Object.defineProperty(response, 'type', { value: type });
  Object.defineProperty(response, 'redirected', { value: redirected });
  Object.defineProperty(response, 'url', { value: url });
  if (status === 0) Object.defineProperty(response, 'status', { value: 0 });
  // A real clone keeps type, url and redirected; a Node clone would drop the overrides.
  const nativeClone = response.clone.bind(response);
  Object.defineProperty(response, 'clone', {
    value: () => {
      const copy = nativeClone();
      for (const [key, value] of Object.entries({ type, redirected, url })) {
        Object.defineProperty(copy, key, { value });
      }
      if (status === 0) Object.defineProperty(copy, 'status', { value: 0 });
      Object.defineProperty(copy, 'clone', { value: response.clone });
      return copy;
    },
  });
  return response;
}

const htmlDoc = (html = DOOR_HTML, extra = {}) =>
  mk(html, { headers: { 'content-type': 'text/html; charset=utf-8' }, url: `${ORIGIN}/admin/door`, ...extra });
const asset = ([type, body]) => mk(body, { headers: { 'content-type': type } });

class FakeCache {
  constructor() {
    this.entries = new Map();
    this.writes = [];
  }
  async put(key, response) {
    const path = new URL(typeof key === 'string' ? key : key.url, ORIGIN).pathname;
    this.writes.push(path);
    this.entries.set(path, { body: await response.clone().text(), type: response.headers.get('content-type') });
  }
  async match(key, options = {}) {
    const path = new URL(typeof key === 'string' ? key : key.url, ORIGIN).pathname;
    const hit = this.entries.get(path);
    if (!hit) return undefined;
    void options; // ignoreSearch is honoured by comparing pathnames only
    return mk(hit.body, { headers: { 'content-type': hit.type ?? 'text/plain' } });
  }
}

class FakeCacheStorage {
  constructor() {
    this.caches = new Map();
  }
  makeCache() {
    return new FakeCache();
  }
  async open(name) {
    if (!this.caches.has(name)) this.caches.set(name, this.makeCache());
    return this.caches.get(name);
  }
  async has(name) {
    return this.caches.has(name);
  }
  async delete(name) {
    return this.caches.delete(name);
  }
  async keys() {
    return [...this.caches.keys()];
  }
}

function network(overrides = {}) {
  const log = [];
  const fetchFn = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, ORIGIN);
    log.push({ path: url.pathname, method: init.method ?? input.method ?? 'GET' });
    if (overrides[url.pathname]) return overrides[url.pathname](url, init);
    if (url.pathname === '/admin/door') return htmlDoc();
    if (ASSETS[url.pathname]) return asset(ASSETS[url.pathname]);
    return mk('not found', { status: 404 });
  };
  return { fetchFn, log };
}

// A serial lock like navigator.locks.request: callbacks run one after another.
function makeLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(() => fn());
    tail = run.catch(() => undefined);
    return run;
  };
}

// The account marker the page writes after the server confirmed a uid (door shell cache fix). The
// suites below run as that one account; contracts/checks/door-shell-account/ covers account changes.
const TEST_ACCOUNT_KEY = '0123456789abcdef0123456789abcdef';

function seedAccountMarker(cacheStorage) {
  if (cacheStorage.caches.has(sw.ACCOUNT_MARKER_CACHE)) return;
  const cache = new FakeCache();
  cache.entries.set(sw.ACCOUNT_KEY, { body: TEST_ACCOUNT_KEY, type: 'text/plain' });
  cacheStorage.caches.set(sw.ACCOUNT_MARKER_CACHE, cache);
}

// Every cache except the account marker, which the helper above seeds into each test.
async function shellKeys(cacheStorage) {
  return (await cacheStorage.keys()).filter((name) => name !== sw.ACCOUNT_MARKER_CACHE);
}

function deps(extra = {}) {
  const cacheStorage = extra.cacheStorage ?? new FakeCacheStorage();
  seedAccountMarker(cacheStorage);
  const net = extra.net ?? network();
  const waits = [];
  return {
    cacheStorage,
    fetchFn: net.fetchFn,
    log: net.log,
    waits,
    waitUntil: (promise) => waits.push(promise),
    now: extra.now ?? (() => Date.now()),
    origin: ORIGIN,
    withLock: extra.withLock === undefined ? makeLock() : extra.withLock,
    request: { url: `${ORIGIN}/admin/door`, method: 'GET', mode: 'navigate', headers: new Headers() },
    ...extra.override,
  };
}

const req = (url, over = {}) => ({ url, method: 'GET', mode: 'cors', hasRange: false, hasRsc: false, ...over });

test('fetch decision: only the door page and its static files are ever handled', () => {
  const rows = [
    [req(`${ORIGIN}/admin/door`, { mode: 'navigate' }), 'door-document'],
    // the trailing-slash form is the framework's redirect; the worker never answers for it
    [req(`${ORIGIN}/admin/door/`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/_next/static/chunks/a.js`), 'static-asset'],
    [req(`${ORIGIN}/_next/static/chunks/a.js?dpl=abc`), 'static-asset'],
    [req(`${ORIGIN}/_next/static/media/f.woff2`), 'static-asset'],
    // never the API, whatever the method
    [req(`${ORIGIN}/api/admin/checkin`, { method: 'POST' }), 'pass'],
    [req(`${ORIGIN}/api/admin/door/manifest`), 'pass'],
    [req(`${ORIGIN}/api/admin/door/offline-batch`, { method: 'POST' }), 'pass'],
    [req(`${ORIGIN}/api/admin/session`, { method: 'DELETE' }), 'pass'],
    [req(`${ORIGIN}/api/tickets/checkout`, { method: 'POST' }), 'pass'],
    [req(`${ORIGIN}/api/tickets/ozow-itn`, { method: 'POST' }), 'pass'],
    [req(`${ORIGIN}/api/anything`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/_next/static/../api/x`), 'pass'],
    // a POST or a range read of an otherwise handled URL
    [req(`${ORIGIN}/admin/door`, { mode: 'navigate', method: 'POST' }), 'pass'],
    [req(`${ORIGIN}/_next/static/chunks/a.js`, { method: 'POST' }), 'pass'],
    [req(`${ORIGIN}/_next/static/chunks/a.js`, { hasRange: true }), 'pass'],
    [req(`${ORIGIN}/admin/door`, { hasRsc: true }), 'pass'],
    // other admin pages, the shop, checkout, payment returns, the public site
    [req(`${ORIGIN}/admin`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/admin/login`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/admin/tickets`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/admin/door/other`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/admin/doors`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/admin/door?x=1`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/tickets/buy`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/tickets/recover?token=1`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/tickets/payment/return`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/national-show`, { mode: 'navigate' }), 'pass'],
    [req(`${ORIGIN}/images/logo.png`), 'pass'],
    [req(`${ORIGIN}/_next/image?url=x`), 'pass'],
    [req(`${ORIGIN}/_next/data/b/x.json`), 'pass'],
    [req(`${ORIGIN}/_next/static/`), 'pass'],
    // another origin, a malformed URL
    [req('https://evil.example/_next/static/chunks/a.js'), 'pass'],
    [req('https://nos.saoc.example/admin/door', { mode: 'navigate' }), 'pass'],
    [req('not a url'), 'pass'],
  ];
  for (const [request, expected] of rows) {
    assert.equal(sw.decideFetch(request, ORIGIN), expected, `${request.method} ${request.url}`);
  }
});

test('handler: a request the worker does not own never reaches respondWith, the network or the cache', async () => {
  const d = deps();
  const calls = { respond: 0 };
  const passes = [
    [`${ORIGIN}/api/admin/checkin`, 'POST', 'cors'],
    [`${ORIGIN}/api/admin/door/manifest`, 'GET', 'cors'],
    [`${ORIGIN}/tickets/buy`, 'GET', 'navigate'],
    [`${ORIGIN}/admin/login`, 'GET', 'navigate'],
  ];
  for (const [url, method, mode] of passes) {
    const event = {
      request: { url, method, mode, headers: new Headers() },
      respondWith: () => {
        calls.respond += 1;
      },
      waitUntil: () => {},
    };
    assert.equal(sw.handleFetchEvent(event, d), 'pass');
  }
  assert.equal(calls.respond, 0);
  assert.equal(d.log.length, 0);
  assert.equal((await shellKeys(d.cacheStorage)).length, 0);
});

test('page reading: absolute and flight-relative references, css fonts, no duplicates', () => {
  assert.deepEqual(sw.extractAssetUrls(DOOR_HTML), [
    '/_next/static/chunks/lazy-ccc.js',
    '/_next/static/chunks/main-aaa.js',
    '/_next/static/css/app-bbb.css',
  ]);
  assert.deepEqual(sw.extractAssetUrls('<p>nothing here</p>'), []);
  assert.deepEqual(
    sw.extractCssAssetUrls(`${CSS} a{background:url("https://x.example/a.png")}`, '/_next/static/css/app-bbb.css', ORIGIN),
    ['/_next/static/media/font-ddd.woff2'],
  );
});

test('cache name follows the file list, so a new deployment gets a new cache', () => {
  const a = sw.cacheNameFor(['/_next/static/a.js']);
  assert.match(a, /^door-shell-v2-[0-9a-f]{8}$/);
  assert.equal(a, sw.cacheNameFor(['/_next/static/a.js']));
  assert.notEqual(a, sw.cacheNameFor(['/_next/static/b.js']));
});

test('storing rules refuse a redirect, a non-page, a cookie and an error', () => {
  assert.equal(sw.isStorableDocument(htmlDoc()), true);
  assert.equal(sw.isStorableDocument(htmlDoc(DOOR_HTML, { redirected: true })), false);
  assert.equal(sw.isStorableDocument(htmlDoc(DOOR_HTML, { status: 500 })), false);
  assert.equal(sw.isStorableDocument(htmlDoc(DOOR_HTML, { type: 'opaque' })), false);
  assert.equal(
    sw.isStorableDocument(mk('x', { headers: { 'content-type': 'text/html', 'set-cookie': 'a=b' } })),
    false,
  );
  assert.equal(sw.isStorableDocument(mk('{}', { headers: { 'content-type': 'application/json' } })), false);
  assert.equal(sw.isStorableAsset(asset(ASSETS['/_next/static/chunks/main-aaa.js'])), true);
  assert.equal(sw.isStorableAsset(mk('<html>portal</html>', { headers: { 'content-type': 'text/html' } })), false);
  assert.equal(sw.isStorableAsset(mk('{}', { headers: { 'content-type': 'application/json' } })), false);
  assert.equal(sw.isStorableAsset(mk('x', { status: 404 })), false);
  assert.equal(sw.isStorableAsset(mk('x', { headers: { 'set-cookie': 'a=b' } })), false);
});

test('install: stores the page, every file and last the manifest; nothing under /api/ is requested', async () => {
  const d = deps();
  const built = await sw.buildShell(d);
  assert.equal(built.files, 4);
  const cache = await d.cacheStorage.open(built.name);
  assert.deepEqual(
    [...cache.entries.keys()].sort(),
    ['/_next/static/chunks/lazy-ccc.js', '/_next/static/chunks/main-aaa.js', '/_next/static/css/app-bbb.css',
      '/_next/static/media/font-ddd.woff2', '/admin/door', '/door-shell-manifest'].sort(),
  );
  assert.equal(cache.writes.at(-1), '/door-shell-manifest');
  assert.equal(d.log.some((entry) => entry.path.startsWith('/api/')), false);
  assert.equal(d.log.every((entry) => entry.method === 'GET'), true);
});

test('install fails as a whole: one bad file leaves no cache and the previous one untouched', async () => {
  const cacheStorage = new FakeCacheStorage();
  const first = await sw.buildShell(deps({ cacheStorage, now: () => 1000 }));
  const broken = network({
    '/_next/static/chunks/lazy-ccc.js': () => mk('boom', { status: 500 }),
    '/admin/door': () => htmlDoc(DOOR_HTML.replace('main-aaa', 'main-new')),
  });
  await assert.rejects(sw.buildShell(deps({ cacheStorage, net: broken, now: () => 2000 })));
  assert.deepEqual(await shellKeys(cacheStorage), [first.name]);
  assert.equal((await sw.completeShells(cacheStorage)).length, 1);
});

test('install refuses what is not the door page', async () => {
  const portal = network({ '/admin/door': () => htmlDoc('<html>Wi-Fi login</html>') });
  await assert.rejects(sw.buildShell(deps({ net: portal })));
  const redirected = network({ '/admin/door': () => htmlDoc(DOOR_HTML, { redirected: true }) });
  await assert.rejects(sw.buildShell(deps({ net: redirected })));
  const opaque = network({ '/admin/door': () => mk('', { status: 0, type: 'opaqueredirect' }) });
  await assert.rejects(sw.buildShell(deps({ net: opaque })));
  const cookie = network({ '/_next/static/chunks/main-aaa.js': () => mk('x', { headers: { 'content-type': 'text/javascript', 'set-cookie': 'a=b' } }) });
  await assert.rejects(sw.buildShell(deps({ net: cookie })));
});

test('activate: keeps the two newest complete caches, deletes older and half-built ones', async () => {
  const cacheStorage = new FakeCacheStorage();
  const names = [];
  for (let i = 1; i <= 3; i += 1) {
    const html = DOOR_HTML.replace('main-aaa', `main-${i}`);
    const net = network({
      '/admin/door': () => htmlDoc(html),
      [`/_next/static/chunks/main-${i}.js`]: () => asset(['text/javascript', 'x']),
    });
    names.push((await sw.buildShell(deps({ cacheStorage, net, now: () => i * 1000 }))).name);
  }
  await cacheStorage.open('door-shell-v2-deadbeef'); // a half-build: no manifest
  await cacheStorage.open('some-other-cache');
  await sw.pruneCaches(cacheStorage);
  assert.deepEqual((await shellKeys(cacheStorage)).sort(), [names[1], names[2], 'some-other-cache'].sort());
});

test('page: online serves the network page and refreshes the stored copy in the background', async () => {
  const d = deps();
  const response = await sw.respondToDocument(d);
  assert.equal(response.status, 200);
  assert.equal(d.waits.length, 1);
  await Promise.all(d.waits);
  assert.equal((await sw.completeShells(d.cacheStorage)).length, 1);
});

test('page: offline, timed out, a portal, or a gateway error serve the stored page', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  const cases = {
    offline: network({ '/admin/door': () => Promise.reject(new TypeError('Failed to fetch')) }),
    portal: network({ '/admin/door': () => htmlDoc('<html>Wi-Fi login</html>') }),
    gateway: network({ '/admin/door': () => htmlDoc(DOOR_HTML, { status: 502 }) }),
  };
  for (const [label, net] of Object.entries(cases)) {
    const response = await sw.respondToDocument(deps({ cacheStorage, net }));
    assert.equal(await response.text(), DOOR_HTML, label);
  }
  const hang = network({ '/admin/door': () => new Promise(() => {}) });
  const started = Date.now();
  const late = await sw.respondToDocument(deps({ cacheStorage, net: hang }));
  assert.equal(await late.text(), DOOR_HTML);
  assert.ok(Date.now() - started < 4500);
});

test('page: offline with nothing stored is an error, never an invented page', async () => {
  const net = network({ '/admin/door': () => Promise.reject(new TypeError('Failed to fetch')) });
  const response = await sw.respondToDocument(deps({ net }));
  assert.equal(response.type, 'error');
});

test('sign-out: the server sending the phone to the login page purges the stored page', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  const login = () => htmlDoc('<html>login</html>', { redirected: true, url: `${ORIGIN}/admin/login` });
  const d = deps({ cacheStorage, net: network({ '/admin/door': login }) });
  const response = await sw.respondToDocument(d);
  assert.equal(await response.text(), '<html>login</html>');
  await Promise.all(d.waits);
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
  const offline = network({ '/admin/door': () => Promise.reject(new TypeError('Failed to fetch')) });
  assert.equal((await sw.respondToDocument(deps({ cacheStorage, net: offline }))).type, 'error');
});

test('sign-out: a manual-redirect answer is probed once and a login redirect purges', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  let calls = 0;
  const net = network({
    '/admin/door': () => {
      calls += 1;
      return calls === 1
        ? mk('', { status: 0, type: 'opaqueredirect' })
        : htmlDoc('<html>login</html>', { redirected: true, url: `${ORIGIN}/admin/login` });
    },
  });
  const d = deps({ cacheStorage, net });
  const response = await sw.respondToDocument(d);
  assert.equal(response.type, 'opaqueredirect');
  await Promise.all(d.waits);
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
});

const redirectNet = (probe) =>
  network({
    '/admin/door': (_url, init) => (init.cache === 'no-store' ? probe() : mk('', { status: 0, type: 'opaqueredirect' })),
  });

test('defect 2: a captive-portal redirect (opaque, followed, other origin, same origin) never replaces the stored page', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  const probes = {
    'followed to another origin': () => htmlDoc('portal', { redirected: true, url: 'https://portal.example/' }),
    'followed to another path': () => htmlDoc('elsewhere', { redirected: true, url: `${ORIGIN}/somewhere-else` }),
    'probe is opaque too': () => mk('', { status: 0, type: 'opaque' }),
    'probe is itself an opaqueredirect': () => mk('', { status: 0, type: 'opaqueredirect' }),
    'probe fails': () => Promise.reject(new TypeError('Failed to fetch')),
  };
  for (const [label, probe] of Object.entries(probes)) {
    const served = await sw.respondToDocument(deps({ cacheStorage, net: redirectNet(probe) }));
    assert.equal(await served.text(), DOOR_HTML, label);
    assert.equal((await sw.completeShells(cacheStorage)).length, 1, label);
  }
});

test('defect 2: a portal that answers the door URL directly (a 200 page, a 302 seen by fetch, a 511) never replaces the stored page', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  const answers = {
    '200 portal page without the marker': () => htmlDoc('<html>Wi-Fi login</html>'),
    '511 network authentication required': () => htmlDoc('<html>Wi-Fi login</html>', { status: 511 }),
    'followed redirect straight to a foreign page': () =>
      htmlDoc('portal', { redirected: true, url: 'https://portal.example/login' }),
    'opaque response': () => mk('', { status: 0, type: 'opaque' }),
  };
  for (const [label, answer] of Object.entries(answers)) {
    const net = network({ '/admin/door': answer });
    const served = await sw.respondToDocument(deps({ cacheStorage, net }));
    assert.equal(await served.text(), DOOR_HTML, label);
  }
});

test('a redirect with no stored page goes to the browser as it came', async () => {
  const cacheStorage = new FakeCacheStorage();
  const foreign = redirectNet(() => htmlDoc('portal', { redirected: true, url: 'https://portal.example/' }));
  const portal = await sw.respondToDocument(deps({ cacheStorage, net: foreign }));
  assert.equal(portal.type, 'opaqueredirect');
  const trailing = network({ '/admin/door/': () => mk('', { status: 0, type: 'opaqueredirect' }) });
  const slash = { ...deps({ cacheStorage, net: trailing }), request: { url: `${ORIGIN}/admin/door/`, method: 'GET', mode: 'navigate', headers: new Headers() } };
  assert.equal(sw.handleFetchEvent({ request: slash.request, respondWith: () => assert.fail('answered'), waitUntil: () => {} }, slash), 'pass');
});

test('sign-out: a 401 purges, a login redirect with a stored page purges', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  const d = deps({ cacheStorage, net: network({ '/admin/door': () => mk('no', { status: 401 }) }) });
  await sw.respondToDocument(d);
  await Promise.all(d.waits);
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
});

test('sign-out during a build: the build throws itself away', async () => {
  const cacheStorage = new FakeCacheStorage();
  let clock = 1000;
  const slow = network({
    '/_next/static/chunks/lazy-ccc.js': async () => {
      clock = 2000;
      await sw.purgeShell(cacheStorage, 1500);
      return asset(ASSETS['/_next/static/chunks/lazy-ccc.js']);
    },
  });
  await assert.rejects(sw.buildShell(deps({ cacheStorage, net: slow, now: () => clock })));
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
  assert.deepEqual((await cacheStorage.keys()).filter((name) => name.startsWith('door-shell-')), []);
});

test('files: stored copy answers a request with a deployment query; a miss goes to the network and is not stored', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  const hit = deps({ cacheStorage, net: network(), override: { request: { url: `${ORIGIN}/_next/static/chunks/main-aaa.js?dpl=x`, method: 'GET', headers: new Headers() } } });
  const served = await sw.respondToAsset(hit);
  assert.equal(await served.text(), 'console.log(1)');
  assert.equal(hit.log.length, 0);
  const miss = deps({ cacheStorage, net: network({ '/_next/static/chunks/extra-eee.js': () => asset(['text/javascript', 'extra']) }), override: { request: { url: `${ORIGIN}/_next/static/chunks/extra-eee.js`, method: 'GET', headers: new Headers() } } });
  await sw.respondToAsset(miss);
  await Promise.all(miss.waits);
  // A file the build did not list is served from the network and never written outside a build.
  const [newest] = await sw.completeShells(cacheStorage);
  assert.equal(newest.cache.entries.has('/_next/static/chunks/extra-eee.js'), false);
  const html = deps({ cacheStorage, net: network({ '/_next/static/chunks/portal.js': () => mk('<html>x</html>', { headers: { 'content-type': 'text/html' } }) }), override: { request: { url: `${ORIGIN}/_next/static/chunks/portal.js`, method: 'GET', headers: new Headers() } } });
  await sw.respondToAsset(html);
  await Promise.all(html.waits);
  assert.equal(newest.cache.entries.has('/_next/static/chunks/portal.js'), false);
});

test('the page side and the worker use the same cache names', () => {
  const ts = readFileSync(new URL('../../../lib/door-offline/door-shell.ts', import.meta.url), 'utf8');
  const read = (name) => new RegExp(`${name} = '([^']+)'`).exec(ts)?.[1];
  assert.equal(read('SHELL_CACHE_PREFIX'), sw.CACHE_PREFIX);
  assert.equal(read('PURGE_MARKER_CACHE'), sw.PURGE_MARKER_CACHE);
  assert.equal(read('PURGE_MARKER_KEY'), sw.MARKER_KEY);
  assert.equal(read('SHELL_MANIFEST_KEY'), sw.MANIFEST_KEY);
});

function buildFor(cacheStorage, id, at) {
  const html = DOOR_HTML.replace('main-aaa', `main-${id}`);
  const net = network({
    '/admin/door': () => htmlDoc(html),
    [`/_next/static/chunks/main-${id}.js`]: () => asset(['text/javascript', `build ${id}`]),
  });
  return sw.buildShell(deps({ cacheStorage, net, now: () => at }));
}

test('rollback: the build last completed or re-validated is current, not the newest original', async () => {
  const cacheStorage = new FakeCacheStorage();
  const a = await buildFor(cacheStorage, 'a', 1000);
  const b = await buildFor(cacheStorage, 'b', 2000);
  assert.equal((await sw.completeShells(cacheStorage))[0].name, b.name);
  const again = await buildFor(cacheStorage, 'a', 3000); // the deployment rolled back to build a
  assert.equal(again.name, a.name);
  assert.equal((await sw.completeShells(cacheStorage))[0].name, a.name);
  const served = await sw.respondToDocument(
    deps({ cacheStorage, net: network({ '/admin/door': () => Promise.reject(new TypeError('offline')) }) }),
  );
  assert.match(await served.text(), /main-a/);
  const c = await buildFor(cacheStorage, 'c', 4000);
  // two newest by stamp: c and the rolled-back a; the older b goes, the active a is not evicted
  assert.deepEqual((await cacheStorage.keys()).filter((n) => n.startsWith('door-shell-')).sort(), [a.name, c.name].sort());
});

class HookedCache extends FakeCache {
  constructor(owner) {
    super();
    this.owner = owner;
  }
  async put(key, response) {
    await this.owner.tick();
    return super.put(key, response);
  }
  async match(key, options) {
    await this.owner.tick();
    return super.match(key, options);
  }
}

// Runs a purge just before the Nth cache operation, so every await in the build is interleaved.
class HookedStorage extends FakeCacheStorage {
  constructor(target) {
    super();
    this.target = target;
    this.count = 0;
    this.fired = false;
    this.inHook = false;
  }
  makeCache() {
    return new HookedCache(this);
  }
  async tick() {
    if (this.inHook || this.fired) return;
    this.count += 1;
    if (this.count !== this.target) return;
    this.fired = true;
    this.inHook = true;
    await sw.purgeShell(this, 9000);
    this.inHook = false;
  }
  async open(name) {
    await this.tick();
    return super.open(name);
  }
  async has(name) {
    await this.tick();
    return super.has(name);
  }
  async delete(name) {
    await this.tick();
    return super.delete(name);
  }
  async keys() {
    await this.tick();
    return super.keys();
  }
}

test('purge wins every race: a purge at each await of a build leaves no shell cache', async () => {
  let interleaved = 0;
  for (let target = 1; target < 200; target += 1) {
    const storage = new HookedStorage(target);
    const net = network();
    await sw.buildShell(deps({ cacheStorage: storage, net, now: () => 1000, override: { epoch: '' } })).catch(() => undefined);
    if (!storage.fired) break; // the build has fewer operations than this: every one was covered
    interleaved += 1;
    const left = (await FakeCacheStorage.prototype.keys.call(storage)).filter((n) => n.startsWith('door-shell-'));
    assert.deepEqual(left, [], `a shell cache survived a purge before operation ${target}`);
  }
  assert.ok(interleaved > 20, 'the sweep reached the build');
});

test('purge wins every race: a purge at each await of a rebuild over an existing cache', async () => {
  for (let target = 1; target < 200; target += 1) {
    const storage = new HookedStorage(Number.MAX_SAFE_INTEGER);
    await sw.buildShell(deps({ cacheStorage: storage, now: () => 1000 }));
    storage.target = target;
    storage.count = 0;
    await sw.buildShell(deps({ cacheStorage: storage, now: () => 2000, override: { epoch: '' } })).catch(() => undefined);
    if (!storage.fired) break;
    const left = (await FakeCacheStorage.prototype.keys.call(storage)).filter((n) => n.startsWith('door-shell-'));
    assert.deepEqual(left, [], `a shell cache survived a purge before operation ${target}`);
  }
});

const LOGIN_URL = `${ORIGIN}/admin/login`;
const LOGIN_BODY = '<html><script src="/_next/static/chunks/main-aaa.js"></script>sign in</html>';

test('finding 1: only the marked door page at exactly /admin/door is ever stored', async () => {
  // a signed-out login page served with 200 at the door path, with the same chunks in it
  const login200 = network({ '/admin/door': () => htmlDoc(LOGIN_BODY) });
  await assert.rejects(sw.buildShell(deps({ net: login200 })));
  const d = deps({ net: login200 });
  const served = await sw.respondToDocument(d);
  assert.equal(await served.text(), LOGIN_BODY);
  await Promise.all(d.waits);
  assert.deepEqual(await shellKeys(d.cacheStorage), []);
  // right marker, wrong place or wrong shape
  assert.equal(sw.isStorableDocument(htmlDoc(DOOR_HTML, { url: LOGIN_URL })), false);
  assert.equal(sw.isStorableDocument(htmlDoc(DOOR_HTML, { url: `${ORIGIN}/admin/door?x=1` })), false);
  assert.equal(sw.isStorableDocument(htmlDoc(DOOR_HTML, { url: `${ORIGIN}/admin/doors` })), false);
  assert.equal(sw.isStorableDocument(htmlDoc(DOOR_HTML, { url: '' })), false);
  assert.equal(sw.isDoorPageHtml(LOGIN_BODY), false);
  assert.equal(sw.isDoorPageHtml(DOOR_HTML), true);
  // an error boundary and an unauthorized page that carry no marker
  for (const body of ['<html>Something went wrong</html>', '<html>Not authorised</html>']) {
    await assert.rejects(sw.buildShell(deps({ net: network({ '/admin/door': () => htmlDoc(body) }) })));
  }
});

test('finding 2: a 401 that arrives after the timeout still purges', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  const slow401 = network({
    '/admin/door': () => new Promise((resolve) => setTimeout(() => resolve(mk('no', { status: 401 })), 3300)),
  });
  const d = deps({ cacheStorage, net: slow401 });
  const served = await sw.respondToDocument(d);
  assert.equal(await served.text(), DOOR_HTML); // the stored page answered at the timeout
  await Promise.all(d.waits);
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
});

test('finding 2: a redirect to login whose target answers 5xx purges, whatever the target status', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  assert.equal(
    sw.classifyDocumentResponse(htmlDoc('x', { status: 503, redirected: true, url: LOGIN_URL }), ORIGIN),
    'signed-out',
  );
  assert.equal(
    sw.classifyDocumentResponse(htmlDoc('x', { status: 503, redirected: true, url: `${ORIGIN}/elsewhere` }), ORIGIN),
    'unavailable',
  );
  let calls = 0;
  const net = network({
    '/admin/door': () => {
      calls += 1;
      return calls === 1
        ? mk('', { status: 0, type: 'opaqueredirect' })
        : htmlDoc('down', { status: 503, redirected: true, url: LOGIN_URL });
    },
  });
  const d = deps({ cacheStorage, net });
  await sw.respondToDocument(d);
  await Promise.all(d.waits);
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
});

class OrderStorage extends FakeCacheStorage {
  constructor() {
    super();
    this.order = [];
  }
  makeCache() {
    const cache = new FakeCache();
    const put = cache.put.bind(cache);
    const { order } = this;
    cache.put = async (key, response) => {
      order.push(cache);
      await new Promise((resolve) => setImmediate(resolve)); // yield inside every write
      return put(key, response);
    };
    return cache;
  }
}

test('finding 3: two workers and a prune under one lock never interleave a cache write', async () => {
  const storage = new OrderStorage();
  const lock = makeLock();
  const one = buildFor2(storage, lock, 'a', 1000);
  const two = buildFor2(storage, lock, 'b', 2000);
  const prune = lock(() => sw.pruneCaches(storage));
  const [a, b] = await Promise.all([one, two, prune]);
  // every cache's writes form one unbroken run
  const runs = [];
  for (const cache of storage.order) if (runs.at(-1) !== cache) runs.push(cache);
  assert.equal(runs.length, new Set(runs).size, 'writes of two caches were interleaved');
  const complete = await sw.completeShells(storage);
  assert.deepEqual(complete.map((c) => c.name).sort(), [a.name, b.name].sort());
  for (const shell of complete) {
    assert.ok(shell.cache.entries.has('/admin/door'));
    for (const path of shell.manifest.assets) assert.ok(shell.cache.entries.has(path), path);
  }
});

function buildFor2(cacheStorage, withLock, id, at) {
  const html = DOOR_HTML.replace('main-aaa', `main-${id}`);
  const net = network({
    '/admin/door': () => htmlDoc(html),
    [`/_next/static/chunks/main-${id}.js`]: () => asset(['text/javascript', `build ${id}`]),
  });
  return sw.buildShell(deps({ cacheStorage, net, withLock, now: () => at }));
}

test('finding 3: without Web Locks nothing is built, and a purge still runs', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  await assert.rejects(sw.buildShell(deps({ cacheStorage, withLock: null })), /no Web Locks/);
  const d = deps({ cacheStorage, withLock: null });
  const served = await sw.respondToDocument(d); // online: network page, refresh finds no lock
  assert.equal(served.status, 200);
  await Promise.all(d.waits);
  assert.equal((await sw.completeShells(cacheStorage)).length, 1);
  await sw.purgeShell(cacheStorage, 5000, null);
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
  assert.equal(sw.lockRunner(undefined), null);
  assert.equal(sw.lockRunner({}), null);
  assert.equal(typeof sw.lockRunner({ locks: { request: () => {} } }), 'function');
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('round 3: a purge issued while a build is stalled holding the lock unserves the stored page at once', async () => {
  const cacheStorage = new FakeCacheStorage();
  const lock = makeLock();
  await sw.buildShell(deps({ cacheStorage, withLock: lock, now: () => 1000 }));
  const html = DOOR_HTML.replace('main-aaa', 'main-new');
  const stalled = network({
    '/admin/door': () => htmlDoc(html),
    '/_next/static/chunks/main-new.js': () => new Promise(() => {}), // never answers
  });
  const building = sw
    .buildShell(deps({ cacheStorage, net: stalled, withLock: lock, now: () => 1500, override: { fetchTimeoutMs: 300 } }))
    .then(() => 'built', (error) => error);
  await tick();
  const purging = sw.purgeShell(cacheStorage, 2000, lock); // waits for the lock, writes its epoch first
  for (let i = 0; i < 5; i += 1) await tick();
  const offline = network({ '/admin/door': () => Promise.reject(new TypeError('Failed to fetch')) });
  const nav = await sw.respondToDocument(deps({ cacheStorage, net: offline, withLock: lock }));
  assert.equal(nav.type, 'error', 'the stored page must not answer after a purge started');
  const offlineFiles = network({ '/_next/static/chunks/main-aaa.js': () => Promise.reject(new TypeError('Failed to fetch')) });
  const file = deps({ cacheStorage, net: offlineFiles, override: { request: { url: `${ORIGIN}/_next/static/chunks/main-aaa.js`, method: 'GET', headers: new Headers() } } });
  assert.equal((await sw.respondToAsset(file)).type, 'error');
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
  // the stalled fetch is cut off, the lock is released, and the deletion then completes
  assert.ok((await building) instanceof Error);
  await purging;
  assert.deepEqual((await cacheStorage.keys()).filter((n) => n.startsWith('door-shell-')), []);
});

test('round 3: a build fetch that never answers is abandoned after the timeout and frees the lock', async () => {
  const lock = makeLock();
  const hang = network({ '/admin/door': () => new Promise(() => {}) });
  const started = Date.now();
  await assert.rejects(
    sw.buildShell(deps({ net: hang, withLock: lock, override: { fetchTimeoutMs: 100 } })),
    /timed out/,
  );
  assert.ok(Date.now() - started < 2000);
  let ran = false;
  await lock(() => {
    ran = true;
  });
  assert.equal(ran, true);
});

test('round 4: a navigation with any framework header is not a plain navigation and is not answered', () => {
  for (const name of ['next-router-state-tree', 'next-router-prefetch', 'Next-Router-Segment-Prefetch', 'next-url', 'rsc']) {
    const event = {
      request: { url: `${ORIGIN}/admin/door`, method: 'GET', mode: 'navigate', headers: new Headers({ [name]: '1' }) },
      respondWith: () => assert.fail(`answered a request carrying ${name}`),
      waitUntil: () => {},
    };
    assert.equal(sw.handleFetchEvent(event, deps()), 'pass', name);
  }
  assert.equal(sw.hasFrameworkHeader(new Headers({ accept: 'text/html', cookie: 'a=b' })), false);
});

test('round 4: a purge written by another tab while the network stalls: the timer answers with an error', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage, now: () => 1000 }));
  const stall = network({
    '/admin/door': async () => {
      await sw.purgeShell(cacheStorage, 2000); // the other tab signs out during the wait
      return new Promise(() => {});
    },
  });
  const response = await sw.respondToDocument(deps({ cacheStorage, net: stall }));
  assert.equal(response.type, 'error');
});

test('defect 1: a page that carries a staff e-mail is never stored', async () => {
  const cacheStorage = new FakeCacheStorage();
  const withEmail = DOOR_HTML.replace('</body>', '<p title="lee@example.org">lee@example.org</p></body>');
  await assert.rejects(sw.buildShell(deps({ cacheStorage, net: network({ '/admin/door': () => htmlDoc(withEmail) }) })));
  assert.equal((await cacheStorage.keys()).filter((name) => name.startsWith(sw.CACHE_PREFIX)).length, 0);
  assert.equal(sw.carriesStaffIdentity(withEmail), true);
  assert.equal(sw.carriesStaffIdentity(DOOR_HTML), false);
});

test('defect 1: every stored document is free of an e-mail address', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage }));
  for (const shell of await sw.completeShells(cacheStorage)) {
    const stored = await (await shell.cache.match(sw.DOOR_PATH)).text();
    assert.equal(sw.carriesStaffIdentity(stored), false);
  }
});

test('defect 4: a purge at 2000 then a build at 1500 (clock corrected backwards) is served', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.buildShell(deps({ cacheStorage, now: () => 1000 }));
  await sw.purgeShell(cacheStorage, 2000);
  assert.equal((await sw.completeShells(cacheStorage)).length, 0);
  await sw.buildShell(deps({ cacheStorage, now: () => 1500 }));
  const shells = await sw.completeShells(cacheStorage);
  assert.equal(shells.length, 1);
  assert.equal(await (await sw.respondToDocument(deps({ cacheStorage, net: network({ '/admin/door': () => Promise.reject(new TypeError('offline')) }) }))).text(), DOOR_HTML);
});

test('defect 4: purges and builds count up whatever the clock says', async () => {
  const cacheStorage = new FakeCacheStorage();
  await sw.purgeShell(cacheStorage, 9000);
  await sw.purgeShell(cacheStorage, 100);
  const epoch = await (await (await cacheStorage.open(sw.PURGE_MARKER_CACHE)).match(sw.MARKER_KEY)).text();
  assert.equal(sw.purgeCountOf(epoch), 2);
  await sw.buildShell(deps({ cacheStorage, now: () => 5000 }));
  await sw.buildShell(deps({ cacheStorage, now: () => 10 }));
  const [first] = await sw.completeShells(cacheStorage);
  assert.equal(first.manifest.generation, 2, 'the later build is the newer shell, though its clock reads earlier');
  assert.equal(first.manifest.purgeGen, 2);
});

test('regression: a 404, 401 or 403 on the door page purges the stored shell', async () => {
  for (const status of [404, 401, 403]) {
    const cacheStorage = new FakeCacheStorage();
    await sw.buildShell(deps({ cacheStorage }));
    assert.equal((await sw.completeShells(cacheStorage)).length, 1, 'shell stored first');
    const refused = () => mk('refused', { status, url: `${ORIGIN}/admin/door`, headers: { 'content-type': 'text/html' } });
    const online = deps({ cacheStorage, net: { log: [], fetchFn: async () => refused() } });
    const answer = await sw.respondToDocument(online);
    await Promise.all(online.waits);
    assert.equal(answer.status, status, 'the server answer reaches the browser untouched');
    assert.equal((await sw.completeShells(cacheStorage)).length, 0, `${status}: shell purged`);
    const offline = deps({ cacheStorage, net: { log: [], fetchFn: async () => { throw new TypeError('offline'); } } });
    const reload = await sw.respondToDocument(offline).catch(() => null);
    assert.ok(reload === null || reload.type === 'error', `${status}: offline reload no longer served`);
  }
});

test('regression: asset file names are not e-mail addresses, real addresses still are', () => {
  for (const name of ['logo@2x.png', 'hero@3x.webp', 'font@1x.woff2', 'a@b.svg', 'next@16.0.1']) {
    assert.equal(sw.carriesStaffIdentity(`<img src="/${name}">`), false, name);
  }
  for (const mail of ['staff.person@saoc.co.za', 'a@b.cd', 'x@host.png.example.com', 'me@site.org']) {
    assert.equal(sw.carriesStaffIdentity(`<span>${mail}</span>`), true, mail);
  }
});

test('regression: upper-case asset extensions are file names, not addresses', () => {
  for (const name of ['logo@2x.PNG', 'icon@3x.WEBP', 'font@1x.Woff2', 'a@b.SVG']) {
    assert.equal(sw.carriesStaffIdentity(`<img src="/${name}">`), false, name);
  }
  for (const mail of ['Staff.Person@SAOC.CO.ZA', 'x@host.PNG.example.com']) {
    assert.equal(sw.carriesStaffIdentity(`<span>${mail}</span>`), true, mail);
  }
});

test('regression: a percent-encoded address is staff identity, a malformed % does not throw', () => {
  assert.equal(sw.carriesStaffIdentity('<a href="/admin?u=staff%40saoc.co.za">x</a>'), true);
  assert.equal(sw.carriesStaffIdentity('<a href="/p/staff%40SAOC.CO.ZA/x">x</a>'), true);
  assert.equal(sw.carriesStaffIdentity('<a href="/x?q=100%&u=staff%40saoc.co.za">x</a>'), true);
  assert.equal(sw.carriesStaffIdentity('<a href="/x?q=100%25&r=%zz">x</a>'), false);
  assert.equal(sw.carriesStaffIdentity('<img src="/logo%402x.png">'), false);
});

test('regression: a double or triple encoded address is staff identity, a long chain of encoding stops', () => {
  assert.equal(sw.carriesStaffIdentity('<a href="/admin?u=staff%2540saoc.co.za">x</a>'), true);
  assert.equal(sw.carriesStaffIdentity('<a href="/admin?u=staff%252540saoc.co.za">x</a>'), true);
  assert.equal(sw.carriesStaffIdentity('<img src="/logo%25402x.png">'), false);
  assert.equal(sw.carriesStaffIdentity(`<a href="/x?q=${'%25'.repeat(40)}">x</a>`), false);
});
