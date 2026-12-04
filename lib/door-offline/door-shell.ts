// Page side of the door service worker (offline door plan F8, spec B11). The worker itself is
// public/door-sw.js. Browser only: nothing here imports a server module.

/** The worker's script and the one URL it controls. The page has no trailing slash. */
export const DOOR_SW_SCRIPT = '/door-sw.js';
export const DOOR_SW_SCOPE = '/admin/door';
export const DOOR_PAGE_PATH = '/admin/door';
const STATIC_PREFIX = '/_next/static/';

// These four equal the constants in public/door-sw.js; contracts/checks/door-service-worker
// compares the two files.
export const SHELL_CACHE_PREFIX = 'door-shell-';
export const PURGE_MARKER_CACHE = 'door-purge-marker';
export const PURGE_MARKER_KEY = '/door-purge-marker';
export const SHELL_MANIFEST_KEY = '/door-shell-manifest';
const MANIFEST_VERSION = 1;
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
  assets: string[];
}

function isManifest(value: unknown): value is ShellManifest {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>; // narrowed to a non-null object above
  return (
    candidate.version === MANIFEST_VERSION &&
    typeof candidate.builtAt === 'number' &&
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
  try {
    return await container.register(DOOR_SW_SCRIPT, {
      scope: DOOR_SW_SCOPE,
      updateViaCache: 'none',
    });
  } catch {
    // Kill switch: a deployment that no longer ships the script removes the worker from every
    // phone that loads the page online. Offline (the probe cannot reach the server) or any
    // other failure leaves an installed worker alone, since it is what boots the page offline.
    if (env.fetchFn !== undefined && (await scriptIsGone(env.fetchFn))) {
      await removeDoorWorker(container, env.cacheStorage, env.nowMs ?? Date.now());
    }
    return null; // private tab or blocked storage: the page stays as F7 left it
  }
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
    const response = await fetchFn(DOOR_SW_SCRIPT, { method: 'HEAD', cache: 'no-store' });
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
    const registration = await container.getRegistration(DOOR_SW_SCOPE);
    if (registration !== undefined) await registration.unregister();
  } catch {
    // Nothing registered or the browser refused: the cache purge below still runs.
  }
  await purgeDoorShell(cacheStorage, nowMs);
}

/**
 * Sign-out: delete every stored copy of the door page and its files, then leave a marker so a
 * build that was in flight discards itself. Safe to call with no worker and no Cache API.
 */
export async function purgeDoorShell(
  cacheStorage: CacheStorage | undefined,
  nowMs: number,
): Promise<void> {
  if (cacheStorage === undefined) return;
  try {
    // The marker comes first: a build that writes after this point sees a changed epoch and
    // deletes what it wrote, so the delete below can never be undone by a late write.
    const marker = await cacheStorage.open(PURGE_MARKER_CACHE);
    await marker.put(PURGE_MARKER_KEY, new Response(`${nowMs}-${Math.random()}`));
    const sweep = async (): Promise<void> => {
      for (const name of await cacheStorage.keys()) {
        if (name.startsWith(SHELL_CACHE_PREFIX)) await cacheStorage.delete(name);
      }
    };
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (locks === undefined) await sweep();
    else await locks.request(SHELL_LOCK_NAME, sweep);
  } catch {
    // A failed purge leaves a page that still depends on the wiped list and the session.
  }
}

async function newestManifest(
  cacheStorage: CacheStorage,
): Promise<{ cache: Cache; manifest: ShellManifest } | null> {
  let best: { cache: Cache; manifest: ShellManifest } | null = null;
  for (const name of await cacheStorage.keys()) {
    if (!name.startsWith(SHELL_CACHE_PREFIX)) continue;
    const cache = await cacheStorage.open(name);
    const stored = await cache.match(SHELL_MANIFEST_KEY);
    if (stored === undefined) continue;
    const parsed: unknown = await stored.json().catch(() => null);
    if (isManifest(parsed) && (best === null || parsed.builtAt > best.manifest.builtAt)) {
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
