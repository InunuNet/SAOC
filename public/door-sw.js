/* Door service worker (offline door plan F8, spec B11). Hand written, no library.
 *
 * Registered by the door page with scope /admin/door. It keeps the door page itself and the
 * hashed /_next/static/ files that page needs, so the page opens again after a reload or a killed
 * tab with no network. It never handles anything else: every other request returns from
 * decideFetch() as 'pass' and the handler does not call respondWith, so the browser sends it
 * straight to the network exactly as if no worker existed. That covers the public site, tickets,
 * checkout, payment returns, every other admin page and everything under /api/.
 *
 * The pure functions below are exported for contracts/checks/door-service-worker/ (node --test).
 */
'use strict';

const DOOR_PATH = '/admin/door';
const LOGIN_PATH = '/admin/login';
const STATIC_PREFIX = '/_next/static/';
// Keep in step with lib/door-offline/door-shell.ts (a contract check compares them).
const CACHE_PREFIX = 'door-shell-';
const CACHE_FORMAT = 'v2-';
const PURGE_MARKER_CACHE = 'door-purge-marker';
const MARKER_KEY = '/door-purge-marker';
const MANIFEST_KEY = '/door-shell-manifest';
const MANIFEST_VERSION = 2;
// The ACTIVE account key, written by the page after the server confirmed a uid. A shell is served
// only when its manifest carries exactly this key (fail closed).
const ACCOUNT_MARKER_CACHE = 'door-account-marker';
const ACCOUNT_KEY = '/door-account-marker';
const REBUILD_MESSAGE = 'door-rebuild-shell';
// One generation older than the newest stays so a page still running on the previous build keeps
// finding its files; everything older goes.
const GENERATIONS_KEPT = 2;
// With a cached page in hand the network gets this long before the cached page is served.
const NAV_TIMEOUT_MS = 3000;
const FETCH_BATCH = 6;
// A fetch inside a build gives up after this long, so a stalled network cannot hold the lock.
const BUILD_FETCH_TIMEOUT_MS = 10000;
// The one exclusive lock every build, refresh, prune and purge-sweep runs under.
const LOCK_NAME = 'door-shell';
// Rendered only by the signed-in door page (components/admin/DoorScannerClient.tsx). A login,
// unauthorized or error page never carries it, so it is what decides that a page may be stored.
const DOOR_MARKER = 'data-door-page="signed-in"';

// A captive portal may answer "network authentication required" at any URL.
const PORTAL_AUTH_STATUS = 511;

const PASS = 'pass';
const DOOR_DOCUMENT = 'door-document';
const STATIC_ASSET = 'static-asset';

// ---------------------------------------------------------------------------------------------
// Decision: which requests the worker touches at all.
// ---------------------------------------------------------------------------------------------

/** @param {{url: string, method: string, mode: string, hasRange: boolean, hasRsc: boolean}} req */
function decideFetch(req, origin) {
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return PASS;
  }
  if (url.origin !== origin) return PASS;
  if (req.method !== 'GET') return PASS;
  if (req.hasRange || req.hasRsc) return PASS;
  const path = url.pathname;
  if (path.startsWith('/api/')) return PASS;
  if (req.mode === 'navigate') {
    // Exactly one URL. /admin/door/ is the framework's redirect to this one; the browser follows
    // it from the network, the worker never answers for it.
    return path === DOOR_PATH && url.search === '' ? DOOR_DOCUMENT : PASS;
  }
  if (path.startsWith(STATIC_PREFIX) && path.length > STATIC_PREFIX.length) return STATIC_ASSET;
  return PASS;
}

// A plain browser navigation carries none of the framework's own request headers; any of them
// (rsc, next-router-state-tree, next-router-prefetch, next-url, ...) makes it not one.
function hasFrameworkHeader(headers) {
  for (const name of headers.keys()) {
    const lower = name.toLowerCase();
    if (lower === 'rsc' || lower === 'next-url' || lower.startsWith('next-router-')) return true;
  }
  return false;
}

function describeRequest(request) {
  return {
    url: request.url,
    method: request.method,
    mode: request.mode,
    hasRange: request.headers.has('range'),
    hasRsc: hasFrameworkHeader(request.headers),
  };
}

// ---------------------------------------------------------------------------------------------
// Reading the page: which static files does it need.
// ---------------------------------------------------------------------------------------------

const ABSOLUTE_REF = /\/_next\/static\/[A-Za-z0-9_\-.\/%~@+]+/g;
// The flight payload lists chunks relative to /_next/, inside an escaped string.
const RELATIVE_REF = /\\?["'](static\/(?:chunks|css|media)\/[A-Za-z0-9_\-.\/%~@+]+)/g;
const CSS_URL_REF = /url\(\s*['"]?([^'")\s]+)['"]?\s*\)/g;

function cleanRef(ref) {
  const trimmed = ref.replace(/[.,]+$/, '');
  const last = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  return last.includes('.') ? trimmed : null;
}

function extractAssetUrls(text) {
  const found = new Set();
  const flat = text.replace(/\\\//g, '/');
  for (const match of flat.matchAll(ABSOLUTE_REF)) {
    const ref = cleanRef(match[0]);
    if (ref !== null) found.add(ref);
  }
  for (const match of flat.matchAll(RELATIVE_REF)) {
    const ref = cleanRef(`/_next/${match[1]}`);
    if (ref !== null) found.add(ref);
  }
  return [...found].sort();
}

function extractCssAssetUrls(css, cssPath, origin) {
  const found = new Set();
  for (const match of css.matchAll(CSS_URL_REF)) {
    try {
      const resolved = new URL(match[1], new URL(cssPath, origin));
      if (resolved.origin === origin && resolved.pathname.startsWith(STATIC_PREFIX)) {
        found.add(resolved.pathname);
      }
    } catch {
      // A reference that does not parse is not a file the page can load.
    }
  }
  return [...found].sort();
}

// The stored page must hold no staff identity (spec F8): an e-mail address in it means the page
// was rendered with the signed-in account, and it is not stored.
// The final label must not be an image, font or script extension: `logo@2x.png` is a file name.
const ASSET_EXTENSIONS = 'png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|css|js|mjs|map';
const EMAIL_PATTERN = new RegExp(
  `[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.(?!(?:${ASSET_EXTENSIONS})(?![A-Za-z0-9]))[A-Za-z]{2,}(?![A-Za-z0-9])`,
  'i',
);

function isDoorPageHtml(html) {
  return html.includes(DOOR_MARKER);
}

// An address can sit percent-encoded in an href or a path (`staff%40saoc.co.za`), or encoded more
// than once (`staff%2540saoc.co.za`). The page is checked as written and after each decoding
// pass, up to MAX_DECODE_PASSES or until the text stops changing. decodeURIComponent throws on a
// malformed `%`, so a text that does not decode as a whole is decoded run by run, leaving a bad
// run as it is.
const MAX_DECODE_PASSES = 3;

function decodePercentSafely(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

function carriesStaffIdentity(html) {
  let text = html;
  for (let pass = 0; pass <= MAX_DECODE_PASSES; pass += 1) {
    if (EMAIL_PATTERN.test(text)) return true;
    const decoded = decodePercentSafely(text);
    if (decoded === text) return false;
    text = decoded;
  }
  return false;
}

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Same files, same name; any new deployment hashes to a new name. */
function cacheNameFor(assetUrls) {
  return `${CACHE_PREFIX}${CACHE_FORMAT}${fnv1a([...assetUrls].sort().join('\n'))}`;
}

// ---------------------------------------------------------------------------------------------
// Response rules: what may be stored.
// ---------------------------------------------------------------------------------------------

function contentType(response) {
  return (response.headers.get('content-type') || '').toLowerCase();
}

// The Fetch spec hides Set-Cookie from scripts, so this can only catch a header an engine leaks.
// The real guarantee is structural: only the two request kinds above are ever stored, and the
// Cache API never replays a cookie.
function carriesCookie(response) {
  return response.headers.has('set-cookie') || response.headers.has('set-cookie2');
}

function isDoorUrl(response) {
  try {
    const url = new URL(response.url);
    return url.pathname === DOOR_PATH && url.search === '';
  } catch {
    return false;
  }
}

function isStorableDocument(response) {
  return (
    response.status === 200 &&
    response.type === 'basic' &&
    !response.redirected &&
    isDoorUrl(response) &&
    contentType(response).includes('text/html') &&
    !carriesCookie(response)
  );
}

function isStorableAsset(response) {
  const type = contentType(response);
  return (
    response.status === 200 &&
    response.type === 'basic' &&
    !response.redirected &&
    !type.includes('text/html') &&
    !type.includes('application/json') &&
    !carriesCookie(response)
  );
}

/**
 * What the network said to a navigation to the door page, from headers alone:
 * 'candidate' (a 200 page to check further), 'signed-out' (the server refused or sent the
 * browser to the login page), 'unavailable' (a failure, a redirect that is not to the login page,
 * or something that is not the server: a stored page answers instead), 'other' (the server
 * answered the door URL with something else; hand it to the browser untouched).
 */
function classifyDocumentResponse(response, origin) {
  if (response.type === 'opaque' || response.type === 'error') return 'unavailable';
  if (response.redirected) {
    // Where the redirect points decides, before the target's own status: a login page that
    // answers 5xx is still the server sending this phone to sign in. Any other redirect (a
    // captive portal, another origin) is not the door page: 'unavailable', so a stored page,
    // when there is one, answers instead of it.
    try {
      const target = new URL(response.url);
      return target.origin === origin && target.pathname === LOGIN_PATH ? 'signed-out' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }
  // 404 counts as refused too: a door page the server no longer has (feature removed) must not
  // keep serving offline from a stored shell.
  if (response.status === 401 || response.status === 403 || response.status === 404) return 'signed-out';
  if (response.status >= 500 || response.status === PORTAL_AUTH_STATUS) return 'unavailable';
  if (isStorableDocument(response)) return 'candidate';
  return response.status === 200 ? 'unavailable' : 'other';
}

// ---------------------------------------------------------------------------------------------
// Cache lifecycle.
// ---------------------------------------------------------------------------------------------

async function shellCacheNames(cacheStorage) {
  const names = await cacheStorage.keys();
  return names.filter((name) => name.startsWith(CACHE_PREFIX));
}

async function readManifest(cache) {
  const response = await cache.match(MANIFEST_KEY);
  if (!response) return null;
  try {
    const manifest = await response.json();
    const valid =
      manifest !== null &&
      manifest.version === MANIFEST_VERSION &&
      typeof manifest.builtAt === 'number' &&
      Number.isInteger(manifest.generation) &&
      Number.isInteger(manifest.purgeGen) &&
      typeof manifest.accountKey === 'string' &&
      manifest.accountKey !== '' &&
      Array.isArray(manifest.assets);
    return valid ? manifest : null;
  } catch {
    return null;
  }
}

/**
 * How many purges have started, or 0. The epoch text is `<count>-<ms>-<random>`. The count is a
 * persisted counter, not a clock: a clock that was corrected backwards cannot make a new shell
 * look older than a purge.
 */
function purgeCountOf(epoch) {
  const count = Number.parseInt(epoch, 10);
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

/** The text of the next epoch: one purge more than the last, stamped with the time for support. */
function nextEpoch(previous, nowMs) {
  return `${purgeCountOf(previous) + 1}-${nowMs}-${Math.random()}`;
}

/** The active account key, or '' when absent or unreadable (fail closed). */
async function readAccountKey(cacheStorage) {
  try {
    if (!(await cacheStorage.has(ACCOUNT_MARKER_CACHE))) return '';
    const hit = await (await cacheStorage.open(ACCOUNT_MARKER_CACHE)).match(ACCOUNT_KEY);
    return hit ? (await hit.text()).trim() : '';
  } catch {
    return '';
  }
}

/**
 * Complete shell caches, newest first (highest build generation). A cache without a manifest is a
 * half-build, and a cache completed under an earlier purge count is never served, even while its
 * deletion still waits for the lock. A shell is also served only for the account the page
 * confirmed: its manifest accountKey must equal a non-empty marker. Neither test reads a clock.
 */
async function completeShells(cacheStorage) {
  const purges = purgeCountOf(await readEpoch(cacheStorage));
  const accountKey = await readAccountKey(cacheStorage);
  if (accountKey === '') return [];
  const shells = [];
  for (const name of await shellCacheNames(cacheStorage)) {
    const cache = await cacheStorage.open(name);
    const manifest = await readManifest(cache);
    if (manifest !== null && manifest.purgeGen === purges && manifest.accountKey === accountKey) {
      shells.push({ name, cache, manifest });
    }
  }
  return shells.sort((a, b) => b.manifest.generation - a.manifest.generation);
}

/** The next build generation: one above every shell cache stored, stale ones included. */
async function nextGeneration(cacheStorage) {
  let newest = 0;
  for (const name of await shellCacheNames(cacheStorage)) {
    const manifest = await readManifest(await cacheStorage.open(name));
    if (manifest !== null) newest = Math.max(newest, manifest.generation);
  }
  return newest + 1;
}

async function pruneCaches(cacheStorage) {
  const keep = new Set((await completeShells(cacheStorage)).slice(0, GENERATIONS_KEPT).map((s) => s.name));
  for (const name of await shellCacheNames(cacheStorage)) {
    if (!keep.has(name)) await cacheStorage.delete(name);
  }
}

/**
 * Sign-out: nothing of the shell stays. The purge epoch changes FIRST, then the caches go under
 * the lock: a build that writes after the epoch changed sees it on its next check and deletes what it wrote,
 * so no write can bring a cache back once the purge has started.
 */
async function purgeShell(cacheStorage, nowMs, withLock) {
  const marker = await cacheStorage.open(PURGE_MARKER_CACHE);
  await marker.put(MARKER_KEY, new Response(nextEpoch(await readEpoch(cacheStorage), nowMs)));
  // The account marker goes with the shell: no sign-out path leaves a key behind.
  await cacheStorage.delete(ACCOUNT_MARKER_CACHE);
  const sweep = async () => {
    for (const name of await shellCacheNames(cacheStorage)) await cacheStorage.delete(name);
  };
  // The epoch above stops a running build at its next write; the sweep then waits its turn. With
  // no Locks API nothing else can be building (builds need it), so the sweep runs directly.
  if (withLock) await withLock(sweep);
  else await sweep();
}

/** The purge epoch: changes whenever any purge starts. '' before the first. */
async function readEpoch(cacheStorage) {
  if (!(await cacheStorage.has(PURGE_MARKER_CACHE))) return '';
  const marker = await (await cacheStorage.open(PURGE_MARKER_CACHE)).match(MARKER_KEY);
  return marker ? marker.text() : '';
}

class PurgedError extends Error {}

/** Every write of a build goes through here: check, write, check again. */
async function guardedPut(cacheStorage, epoch, cache, key, response) {
  if ((await readEpoch(cacheStorage)) !== epoch) throw new PurgedError('door-sw: signed out during the build');
  await cache.put(key, response);
  if ((await readEpoch(cacheStorage)) !== epoch) throw new PurgedError('door-sw: signed out during the build');
}

/** A fetch of a build: aborted and rejected after the timeout, so the lock is never held for ever. */
function fetchBounded(deps, input, init) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('door-sw: a build fetch timed out'));
    }, deps.fetchTimeoutMs ?? BUILD_FETCH_TIMEOUT_MS);
  });
  return Promise.race([deps.fetchFn(input, { ...init, signal: controller.signal }), timeout]).finally(() =>
    clearTimeout(timer),
  );
}

/** A build that finds the epoch changed stops here and releases the lock at once. */
async function assertNotPurged(deps) {
  if ((await readEpoch(deps.cacheStorage)) !== deps.epoch) {
    throw new PurgedError('door-sw: signed out during the build');
  }
}

async function fetchStatic(deps, path) {
  const response = await fetchBounded(deps, path, { credentials: 'same-origin', cache: 'reload' });
  if (!isStorableAsset(response)) throw new Error(`door-sw: ${path} is not a cacheable file`);
  return response;
}

async function fetchStaticBatches(deps, paths, into) {
  for (let i = 0; i < paths.length; i += FETCH_BATCH) {
    const batch = paths.slice(i, i + FETCH_BATCH);
    await assertNotPurged(deps);
    const responses = await Promise.all(batch.map((path) => fetchStatic(deps, path)));
    await assertNotPurged(deps);
    batch.forEach((path, index) => into.set(path, responses[index]));
  }
}

async function cssReferences(assets, origin) {
  const found = new Set();
  for (const [path, response] of assets) {
    if (!contentType(response).includes('text/css')) continue;
    const css = await response.clone().text();
    for (const ref of extractCssAssetUrls(css, path, origin)) {
      if (!assets.has(ref)) found.add(ref);
    }
  }
  return [...found].sort();
}

async function openDocument(deps) {
  if (deps.initialDocument) return deps.initialDocument;
  return fetchBounded(deps, DOOR_PATH, { redirect: 'manual', credentials: 'same-origin', cache: 'reload' });
}

/**
 * Stores the door page and every file it needs, all or nothing. A failure at any step deletes
 * what was written and throws, so a half cache never becomes the one that boots the page. The
 * manifest is written last: a cache without one is never used and is pruned.
 */
function buildShell(deps) {
  // Without the Locks API two workers could write the same caches, so nothing is built.
  if (!deps.withLock) return Promise.reject(new Error('door-sw: no Web Locks, not building'));
  return deps.withLock(() => buildLocked(deps));
}

async function buildLocked(outer) {
  const epoch = outer.epoch ?? (await readEpoch(outer.cacheStorage));
  const deps = { ...outer, epoch };
  await assertNotPurged(deps);
  const accountKey = await readAccountKey(outer.cacheStorage);
  if (accountKey === '') return { skipped: 'no-account' };
  const document = await openDocument(deps);
  if (!isStorableDocument(document)) throw new Error('door-sw: the door page was not served');
  const html = await document.clone().text();
  if (!isDoorPageHtml(html)) throw new Error('door-sw: the response is not the door page');
  if (carriesStaffIdentity(html)) throw new Error('door-sw: the door page carries a staff e-mail, not stored');
  const refs = extractAssetUrls(html);

  const assets = new Map();
  await fetchStaticBatches(deps, refs, assets);
  await fetchStaticBatches(deps, await cssReferences(assets, deps.origin), assets);

  const paths = [...assets.keys()].sort();
  const name = cacheNameFor(paths);
  const cs = deps.cacheStorage;
  let created = false;
  try {
    // A complete cache of the same files is reused (a rollback to a build still kept), but its
    // stamp is renewed below: "current" is the cache last completed or re-validated, never the
    // one with the newest original build time.
    const reuse = (await cs.has(name)) && (await readManifest(await cs.open(name))) !== null;
    if (!reuse) {
      await cs.delete(name); // a half-build under this name is never reused
      created = true;
    }
    const cache = await cs.open(name);
    if (!reuse) {
      for (const [path, response] of assets) {
        await guardedPut(cs, epoch, cache, path, response.clone());
      }
    }
    await guardedPut(cs, epoch, cache, DOOR_PATH, document.clone());
    // The account changed while this build ran: what it fetched belongs to the old account.
    if ((await readAccountKey(cs)) !== accountKey) {
      throw new PurgedError('door-sw: the account changed during the build');
    }
    const manifest = {
      version: MANIFEST_VERSION,
      builtAt: deps.now(), // for support only; no decision reads it
      generation: await nextGeneration(cs),
      purgeGen: purgeCountOf(epoch),
      accountKey,
      assets: paths,
    };
    await guardedPut(cs, epoch, cache, MANIFEST_KEY, new Response(JSON.stringify(manifest)));
  } catch (error) {
    // After a purge no shell cache may exist, so even a reused one is deleted.
    if (created || error instanceof PurgedError) await cs.delete(name);
    throw error;
  }
  await pruneCaches(cs);
  return { name, files: paths.length };
}

// ---------------------------------------------------------------------------------------------
// Serving.
// ---------------------------------------------------------------------------------------------

async function cachedDocument(cacheStorage) {
  for (const shell of await completeShells(cacheStorage)) {
    const hit = await shell.cache.match(DOOR_PATH, { ignoreVary: true });
    if (hit) return hit;
  }
  return null;
}

/** Asks the network for the page. Never throws: a failure is 'unavailable'. */
async function askNetworkForDocument(deps) {
  let response;
  try {
    response = await deps.fetchFn(deps.request);
  } catch {
    return { kind: 'unavailable', response: null };
  }
  let kind = classifyDocumentResponse(response, deps.origin);
  if (response.type === 'opaqueredirect') kind = await classifyRedirect(deps);
  if (kind !== 'candidate') return { kind, response };
  const forShell = response.clone();
  try {
    const html = await response.clone().text();
    if (!isDoorPageHtml(html)) return { kind: 'unavailable', response };
  } catch {
    return { kind: 'unavailable', response };
  }
  return { kind: 'door', response, forShell };
}

// A navigation is fetched with redirect "manual", so a redirect cannot be read. Ask again with
// redirects followed, only to learn whether the server sent the browser to the login page.
async function classifyRedirect(deps) {
  try {
    const probe = await deps.fetchFn(DOOR_PATH, { credentials: 'same-origin', cache: 'no-store' });
    return classifyDocumentResponse(probe, deps.origin) === 'signed-out' ? 'signed-out' : 'unavailable';
  } catch {
    return 'unavailable'; // a redirect that cannot be followed is not the door page
  }
}

function afterTimeout(ms) {
  return new Promise((resolve) => setTimeout(() => resolve({ kind: 'unavailable', response: null }), ms));
}

/** What a network answer means for the stored shell, whenever it arrives (even after a timeout). */
async function actOnOutcome(deps, outcome) {
  if (outcome.kind === 'door') await refreshShell(deps, outcome.forShell);
  else if (outcome.kind === 'signed-out') {
    await purgeShell(deps.cacheStorage, deps.now(), deps.withLock);
  }
}

async function respondToDocument(deps) {
  // The epoch is read before the page is chosen and before the network answers: a purge that lands
  // while this page is in flight keeps it from being stored, and from being served (below).
  const epoch = await readEpoch(deps.cacheStorage).catch(() => '');
  const cached = await cachedDocument(deps.cacheStorage).catch(() => null);
  deps = { ...deps, epoch };
  const asking = askNetworkForDocument(deps);
  // The answer is acted on even when it arrives after the stored page was already served.
  deps.waitUntil(asking.then((outcome) => actOnOutcome(deps, outcome)).catch(() => undefined));
  const outcome = cached === null ? await asking : await Promise.race([asking, afterTimeout(NAV_TIMEOUT_MS)]);
  if (outcome.kind === 'door' || outcome.kind === 'signed-out' || outcome.kind === 'other') {
    return outcome.response;
  }
  if (cached !== null) {
    // Another tab may have signed out while the network stalled: check again at the moment of
    // answering, and fail closed when the epoch cannot be read.
    const now = await readEpoch(deps.cacheStorage).catch(() => null);
    return now === epoch ? cached : Response.error();
  }
  return outcome.response || Response.error();
}

/** Background: the page just loaded online, so make the stored copy match it. */
function refreshShell(deps, document) {
  // A failed build leaves the previous complete cache serving.
  return buildShell({ ...deps, initialDocument: document }).catch(() => undefined);
}

async function respondToAsset(deps) {
  for (const shell of await completeShells(deps.cacheStorage)) {
    const hit = await shell.cache.match(deps.request, { ignoreSearch: true, ignoreVary: true });
    if (hit) return hit;
  }
  let response;
  try {
    response = await deps.fetchFn(deps.request);
  } catch {
    return Response.error();
  }
  return response;
}

function handleFetchEvent(event, deps) {
  const decision = decideFetch(describeRequest(event.request), deps.origin);
  if (decision === PASS) return PASS;
  const full = { ...deps, request: event.request, waitUntil: (p) => event.waitUntil(p) };
  event.respondWith(decision === DOOR_DOCUMENT ? respondToDocument(full) : respondToAsset(full));
  return decision;
}

// ---------------------------------------------------------------------------------------------
// Wiring (only inside a real worker).
// ---------------------------------------------------------------------------------------------

/** Runs a function under the one exclusive lock; null when the browser has no Web Locks. */
function lockRunner(nav) {
  if (!nav || !nav.locks || typeof nav.locks.request !== 'function') return null;
  return (fn) => nav.locks.request(LOCK_NAME, fn);
}

function workerDeps() {
  return {
    fetchFn: (input, init) => fetch(input, init),
    cacheStorage: caches,
    now: () => Date.now(),
    origin: self.location.origin,
    withLock: lockRunner(self.navigator),
  };
}

if (typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  // A failed build rejects here, which fails the install: the previous worker keeps serving.
  // skipWaiting only swaps which worker answers requests; it never reloads or navigates a page.
  self.addEventListener('install', (event) => {
    event.waitUntil(buildShell(workerDeps()).then(() => self.skipWaiting()));
  });
  // No clients.claim(): an open page keeps the worker it started with until it is reloaded.
  self.addEventListener('activate', (event) => {
    const { withLock } = workerDeps();
    event.waitUntil(withLock ? withLock(() => pruneCaches(caches)) : Promise.resolve());
  });
  // The page asks for a rebuild after it bound a new account. No payload is trusted.
  self.addEventListener('message', (event) => {
    if (event.data && event.data.type === REBUILD_MESSAGE) {
      event.waitUntil(buildShell(workerDeps()).catch(() => undefined));
    }
  });
  self.addEventListener('fetch', (event) => {
    handleFetchEvent(event, workerDeps());
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ACCOUNT_KEY,
    ACCOUNT_MARKER_CACHE,
    CACHE_FORMAT,
    carriesStaffIdentity,
    CACHE_PREFIX,
    DOOR_DOCUMENT,
    DOOR_MARKER,
    DOOR_PATH,
    GENERATIONS_KEPT,
    LOCK_NAME,
    MANIFEST_KEY,
    MARKER_KEY,
    PASS,
    PURGE_MARKER_CACHE,
    STATIC_ASSET,
    buildShell,
    cacheNameFor,
    classifyDocumentResponse,
    completeShells,
    decideFetch,
    purgeCountOf,
    extractAssetUrls,
    extractCssAssetUrls,
    handleFetchEvent,
    hasFrameworkHeader,
    isDoorPageHtml,
    isStorableAsset,
    lockRunner,
    isStorableDocument,
    pruneCaches,
    purgeShell,
    readAccountKey,
    respondToAsset,
    respondToDocument,
  };
}
