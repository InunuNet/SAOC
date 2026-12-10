// Page side of the door service worker (offline door plan F8, spec B11). The worker itself is
// public/door-sw.js. Browser only: nothing here imports a server module.

/** The worker's script and the one URL it controls. The page has no trailing slash. */
export const DOOR_SW_SCRIPT = '/door-sw.js';
export const DOOR_SW_SCOPE = '/admin/door';
export const DOOR_PAGE_PATH = '/admin/door';
const STATIC_PREFIX = '/_next/static/';

// These equal the constants in public/door-sw.js; contracts/checks/door-service-worker and
// lib/door-offline/shell-account.test.ts compare the two files.
export const SHELL_CACHE_PREFIX = 'door-shell-';
export const PURGE_MARKER_CACHE = 'door-purge-marker';
export const PURGE_MARKER_KEY = '/door-purge-marker';
export const SHELL_MANIFEST_KEY = '/door-shell-manifest';
/** The active account key: the worker serves a shell only when its manifest carries this value. */
export const ACCOUNT_MARKER_CACHE = 'door-account-marker';
export const ACCOUNT_MARKER_KEY = '/door-account-marker';
export const SHELL_MANIFEST_VERSION = 2;
const MANIFEST_VERSION = SHELL_MANIFEST_VERSION;
// Same name as LOCK_NAME in public/door-sw.js: the page's purge sweep and the worker's builds
// take turns on it.
const SHELL_LOCK_NAME = 'door-shell';

export interface ShellStatus {
  /** A worker for the door page is installed and active. */
  workerActive: boolean;
  /** The stored page and every file listed for it, and every file the page loaded, are cached. */
  shellComplete: boolean;
  /** Paths the check could not find in the cache (never shown; for the support person). */
  missing: string[];
}

export const NO_SHELL: ShellStatus = { workerActive: false, shellComplete: false, missing: [] };

interface ShellManifest {
  version: number;
  builtAt: number;
  /** Build counter: the highest is the newest shell. Never a clock. */
  generation: number;
  /** The purge count the shell was built under; it serves only while no later purge began. */
  purgeGen: number;
  /** The account the shell was built for (hash of the uid); the worker compares it to the marker. */
  accountKey: string;
  assets: string[];
}

function isManifest(value: unknown): value is ShellManifest {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>; // narrowed to a non-null object above
  return (
    candidate.version === MANIFEST_VERSION &&
    typeof candidate.builtAt === 'number' &&
    Number.isInteger(candidate.generation) &&
    Number.isInteger(candidate.purgeGen) &&
    typeof candidate.accountKey === 'string' &&
    candidate.accountKey !== '' &&
    Array.isArray(candidate.assets) &&
    candidate.assets.every((entry) => typeof entry === 'string')
  );
}

/**
 * Registers the worker. Production only: in development the chunks are not hashed, and a
 * cache-first worker would serve stale code. Returns null when the browser cannot or will not.
 */
export async function registerDoorShell(
  container: ServiceWorkerContainer | undefined,
  isProduction: boolean,
  env: ShellEnv = {},
): Promise<ServiceWorkerRegistration | null> {
  if (container === undefined) return null;
  if (!isProduction) {
    await removeDoorWorker(container, env.cacheStorage, env.nowMs ?? Date.now());
    return null;
  }
  // Kill switch: probe the script ourselves before registering, because register() on a phone
  // that already has this worker resolves with it even when the script is now 404 or 410. A
  // deployment that no longer ships the script removes the worker from every phone that loads
  // the page online. Offline or a 5xx leaves an installed worker alone: it boots the page offline.
  const removeIfGone = async (): Promise<boolean> => {
    if (env.fetchFn === undefined || !(await scriptIsGone(env.fetchFn))) return false;
    await removeDoorWorker(container, env.cacheStorage, env.nowMs ?? Date.now());
    return true;
  };
  if (await removeIfGone()) return null;
  let registration: ServiceWorkerRegistration;
  try {
    registration = await container.register(DOOR_SW_SCRIPT, {
      scope: DOOR_SW_SCOPE,
      updateViaCache: 'none',
    });
  } catch {
    return null; // private tab or blocked storage: the page stays as F7 left it
  }
  try {
    await registration.update();
  } catch {
    // The update check could not fetch the script: the server may have just removed it.
    if (await removeIfGone()) return null;
  }
  return registration;
}

/** Optional browser services, passed in so the page logic stays testable. */
export interface ShellEnv {
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
  cacheStorage?: CacheStorage;
  nowMs?: number;
}

const SCRIPT_GONE_STATUSES = [404, 410];

async function scriptIsGone(fetchFn: NonNullable<ShellEnv['fetchFn']>): Promise<boolean> {
  try {
    const response = await fetchFn(DOOR_SW_SCRIPT, { cache: 'no-store' });
    return SCRIPT_GONE_STATUSES.includes(response.status);
  } catch {
    return false; // no network: the server did not say the script is gone
  }
}

/** Unregisters this scope's worker and deletes every stored door page. Never throws. */
export async function removeDoorWorker(
  container: ServiceWorkerContainer,
  cacheStorage: CacheStorage | undefined,
  nowMs: number,
): Promise<void> {
  try {
    const all =
      typeof container.getRegistrations === 'function'
        ? (await container.getRegistrations()).filter((r) => new URL(r.scope).pathname === DOOR_SW_SCOPE)
        : [];
    const one = await container.getRegistration(DOOR_SW_SCOPE);
    for (const registration of new Set(one === undefined ? all : [...all, one])) {
      await registration.unregister();
    }
  } catch {
    // Nothing registered or the browser refused: the cache purge below still runs.
  }
  await purgeDoorShell(cacheStorage, nowMs);
}

/** Sign-out waits for the cache deletion at most this long; the epoch already unserves them. */
export const PURGE_WAIT_MS = 2000;

type LockRunner = Pick<LockManager, 'request'>;

function pageLocks(): LockRunner | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.locks;
}

/**
 * Sign-out: write the purge epoch first, at once. Every reader treats a cache completed before
 * the epoch as gone, and a build in flight discards itself at its next write. The deletion then
 * waits its turn for the lock (a build holds it while it fetches), but this function waits for it
 * only PURGE_WAIT_MS: the session ends regardless, and any cache still there is deleted by the
 * worker's next build or prune. Safe to call with no worker and no Cache API.
 */
export async function purgeDoorShell(
  cacheStorage: CacheStorage | undefined,
  nowMs: number,
  locks: LockRunner | undefined = pageLocks(),
  waitMs: number = PURGE_WAIT_MS,
): Promise<void> {
  if (cacheStorage === undefined) return;
  try {
    const marker = await cacheStorage.open(PURGE_MARKER_CACHE);
    const next = (await purgeCount(cacheStorage)) + 1;
    await marker.put(PURGE_MARKER_KEY, new Response(`${next}-${nowMs}-${Math.random()}`));
  } catch {
    // A failed marker still leaves the sweep below to try.
  }
  const sweep = async (): Promise<void> => {
    for (const name of await cacheStorage.keys()) {
      if (name.startsWith(SHELL_CACHE_PREFIX)) await cacheStorage.delete(name);
    }
  };
  const clearingMarker = cacheStorage.delete(ACCOUNT_MARKER_CACHE).then(
    () => undefined,
    () => undefined, // the epoch above already unserves every stored page
  );
  const sweeping = (locks === undefined ? sweep() : locks.request(SHELL_LOCK_NAME, sweep)).catch(
    () => undefined, // storage refused: the epoch above already unserves every stored page
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  await Promise.race([Promise.all([clearingMarker, sweeping]), bound]);
  clearTimeout(timer);
}

/** How many purges have started (the epoch text is `<count>-<ms>-<random>`), or 0. */
async function purgeCount(cacheStorage: CacheStorage): Promise<number> {
  if (!(await cacheStorage.keys()).includes(PURGE_MARKER_CACHE)) return 0;
  const stored = await (await cacheStorage.open(PURGE_MARKER_CACHE)).match(PURGE_MARKER_KEY);
  const count = Number.parseInt(stored === undefined ? '' : await stored.text(), 10);
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

/** The active account key, or '' when absent (fail closed). */
export async function readAccountMarker(cacheStorage: CacheStorage): Promise<string> {
  if (!(await cacheStorage.keys()).includes(ACCOUNT_MARKER_CACHE)) return '';
  const stored = await (await cacheStorage.open(ACCOUNT_MARKER_CACHE)).match(ACCOUNT_MARKER_KEY);
  return stored === undefined ? '' : (await stored.text()).trim();
}

async function newestManifest(
  cacheStorage: CacheStorage,
): Promise<{ cache: Cache; manifest: ShellManifest } | null> {
  let best: { cache: Cache; manifest: ShellManifest } | null = null;
  const purges = await purgeCount(cacheStorage);
  const accountKey = await readAccountMarker(cacheStorage);
  if (accountKey === '') return null;
  for (const name of await cacheStorage.keys()) {
    if (!name.startsWith(SHELL_CACHE_PREFIX)) continue;
    const cache = await cacheStorage.open(name);
    const stored = await cache.match(SHELL_MANIFEST_KEY);
    if (stored === undefined) continue;
    const parsed: unknown = await stored.json().catch(() => null);
    if (
      isManifest(parsed) &&
      parsed.purgeGen === purges &&
      parsed.accountKey === accountKey &&
      (best === null || parsed.generation > best.manifest.generation)
    ) {
      best = { cache, manifest: parsed };
    }
  }
  return best;
}

/** Paths of the /_next/static/ files this page actually loaded (scripts, styles, fonts). */
export function loadedStaticPaths(entries: ReadonlyArray<{ name: string }>): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    try {
      const { pathname } = new URL(entry.name, 'https://door.invalid');
      if (pathname.startsWith(STATIC_PREFIX)) paths.add(pathname);
    } catch {
      // not a URL; not a file the cache could hold
    }
  }
  return [...paths].sort();
}

/**
 * Spec B11: "a ready for offline check fetches every script the page uses from the cache".
 * Looks each file up in the stored shell: the page, every file listed when it was built, and
 * every /_next/static/ file this tab loaded.
 */
export async function readShellStatus(deps: {
  container: ServiceWorkerContainer | undefined;
  cacheStorage: CacheStorage | undefined;
  loadedPaths: string[];
}): Promise<ShellStatus> {
  const { container, cacheStorage, loadedPaths } = deps;
  if (container === undefined || cacheStorage === undefined) return NO_SHELL;
  try {
    const registration = await container.getRegistration(DOOR_SW_SCOPE);
    const workerActive = registration?.active?.state === 'activated';
    const shell = await newestManifest(cacheStorage);
    if (shell === null) return { workerActive, shellComplete: false, missing: [DOOR_PAGE_PATH] };
    const wanted = [...new Set([...shell.manifest.assets, ...loadedPaths])];
    const missing: string[] = [];
    if ((await shell.cache.match(DOOR_PAGE_PATH, { ignoreVary: true })) === undefined) {
      missing.push(DOOR_PAGE_PATH);
    }
    for (const path of wanted) {
      // Only the current cache counts: a half-built one elsewhere must not make this one look whole.
      const hit = await shell.cache.match(path, { ignoreSearch: true, ignoreVary: true });
      if (hit === undefined) missing.push(path);
    }
    return { workerActive, shellComplete: missing.length === 0, missing };
  } catch {
    return NO_SHELL;
  }
}
