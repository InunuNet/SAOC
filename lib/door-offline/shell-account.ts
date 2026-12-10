// Binds the stored door shell to the account the server confirmed (door shell cache fix). The
// worker (public/door-sw.js) serves a shell only when its manifest accountKey equals the marker
// this module writes, so a shell built for one account is never served for another. Browser only.
import {
  ACCOUNT_MARKER_CACHE,
  DOOR_SW_SCOPE,
  ACCOUNT_MARKER_KEY,
  purgeDoorShell,
  readAccountMarker,
} from './door-shell';

const KEY_PREFIX = 'saoc-door:';
const KEY_HEX_LENGTH = 32;
const BYTE_HEX_WIDTH = 2;
const HEX_RADIX = 16;
export const REBUILD_MESSAGE = 'door-rebuild-shell';

export type BindResult = 'unchanged' | 'rebound' | 'unbound';

type LockRunner = Pick<LockManager, 'request'>;

/**
 * The account key: the first 32 hex characters of sha256("saoc-door:" + uid). Never the uid, never
 * an e-mail. Null when crypto.subtle is missing or fails, so the caller fails closed.
 */
export async function accountKeyOf(
  uid: string,
  subtle: Pick<SubtleCrypto, 'digest'> | undefined,
): Promise<string | null> {
  if (subtle === undefined || uid === '') return null;
  try {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(`${KEY_PREFIX}${uid}`));
    const hex = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(HEX_RADIX).padStart(BYTE_HEX_WIDTH, '0'))
      .join('');
    return hex.slice(0, KEY_HEX_LENGTH);
  } catch {
    return null;
  }
}

export interface BindDeps {
  cacheStorage: CacheStorage | undefined;
  uid: string;
  nowMs: number;
  subtle: Pick<SubtleCrypto, 'digest'> | undefined;
  /** True while this answer is still the newest confirmation (no sign-in or sign-out since). */
  stillCurrent: () => boolean;
  locks: LockRunner | undefined;
  /** Posts `{ type: 'door-rebuild-shell' }` to the active worker. */
  notifyWorker: () => void;
}

/**
 * Makes the stored shell belong to `uid`. Same account: nothing happens. A different account, or
 * no way to compute the key: everything stored is purged first (the epoch bump also stops a build
 * that began under the old account), and only a confirmed-current answer writes the new marker and
 * asks the worker to rebuild.
 */
export async function bindShellAccount(deps: BindDeps): Promise<BindResult> {
  const { cacheStorage } = deps;
  if (cacheStorage === undefined) return 'unbound';
  // A newer sign-in or sign-out already ran: this answer must neither purge nor bind.
  if (!deps.stillCurrent()) return 'unbound';
  const key = await accountKeyOf(deps.uid, deps.subtle);
  if (key !== null && (await readAccountMarker(cacheStorage).catch(() => '')) === key) {
    return 'unchanged';
  }
  await purgeDoorShell(cacheStorage, deps.nowMs, deps.locks);
  if (key === null) return 'unbound';
  if (!deps.stillCurrent()) return 'unbound';
  const marker = await cacheStorage.open(ACCOUNT_MARKER_CACHE);
  await marker.put(ACCOUNT_MARKER_KEY, new Response(key));
  deps.notifyWorker();
  return 'rebound';
}

/** The browser wiring: the page's cache storage, Web Crypto, Web Locks and the active worker. */
export async function bindShellAccountInBrowser(uid: string, stillCurrent: () => boolean): Promise<void> {
  try {
    await bindShellAccount({
      cacheStorage: typeof caches === 'undefined' ? undefined : caches,
      uid,
      nowMs: Date.now(),
      subtle: typeof crypto === 'undefined' ? undefined : crypto.subtle,
      stillCurrent,
      locks: typeof navigator === 'undefined' ? undefined : navigator.locks,
      notifyWorker: () => {
        void navigator.serviceWorker
          ?.getRegistration(DOOR_SW_SCOPE)
          .then((registration) => registration?.active?.postMessage({ type: REBUILD_MESSAGE }))
          .catch(() => undefined); // no worker: the next online load builds the shell
      },
    });
  } catch (error) {
    console.error('Door shell: binding the account failed', {
      operation: 'door shell bind',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
  }
}
