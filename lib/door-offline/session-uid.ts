// The door page stored for offline reloads carries no staff identity (offline door plan F8), so
// the scanner learns the signed-in uid here: from the server while online, and from the list the
// phone already holds when the server cannot be reached. The stored list is trusted only when
// its uid is the one the server confirmed in this browser session: a leftover list of another
// account is never adopted. A server that answers 401 or 403 is not "offline": it means no uid,
// the confirmation is dropped, and the stored list is not used.
import type { StoredListMeta } from '@/lib/door-offline/store';

export const DOOR_SESSION_URL = '/api/admin/door/session';

export interface SessionUidDeps {
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>;
  readStoredMeta: () => Promise<Pick<StoredListMeta, 'uid'> | null>;
  /** The uid the session route last confirmed in this browser session, or null. */
  readConfirmedUid: () => string | null;
  /** Remembers the confirmed uid for this browser session; null forgets it. */
  writeConfirmedUid: (uid: string | null) => void;
  /** Counts the clears of the confirmed uid; an answer that began before one is stale. */
  readEpoch: () => number;
  /** The session route confirmed `uid` (after it was stored). Fire and forget. */
  onConfirmed?: (uid: string) => void;
  /** The session route refused (401/403) and nothing newer cleared the uid meanwhile. */
  onRefused?: () => void;
}

export async function resolveSessionUid(deps: SessionUidDeps): Promise<string | null> {
  const epochAtStart = deps.readEpoch();
  let response: Response;
  try {
    response = await deps.fetchFn(DOOR_SESSION_URL, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return storedUid(deps, epochAtStart); // no network: the list this phone holds names its account
  }
  if (response.status >= 500) return storedUid(deps, epochAtStart);
  if (!response.ok) {
    // A delayed 401 of an earlier session must not clear the uid a later sign-in confirmed.
    if (deps.readEpoch() === epochAtStart) {
      deps.writeConfirmedUid(null);
      deps.onRefused?.();
    }
    return null;
  }
  const body: unknown = await response.json().catch(() => null);
  // A sign-in or sign-out ended this account's session while the answer was in flight: the answer
  // names an account that may no longer be the signed-in one, so it is neither kept nor used.
  if (deps.readEpoch() !== epochAtStart) return null;
  if (typeof body === 'object' && body !== null && 'uid' in body) {
    const { uid } = body as { uid: unknown }; // 'uid' in body checked above
    if (typeof uid === 'string' && uid !== '') {
      deps.writeConfirmedUid(uid);
      deps.onConfirmed?.(uid);
      return uid;
    }
  }
  return null;
}

async function storedUid(deps: SessionUidDeps, epochAtStart: number): Promise<string | null> {
  try {
    const confirmed = deps.readConfirmedUid();
    const stored = (await deps.readStoredMeta())?.uid ?? null;
    if (deps.readEpoch() !== epochAtStart) return null; // a sign-in or sign-out came meanwhile
    return confirmed !== null && stored === confirmed ? stored : null;
  } catch {
    return null;
  }
}
