// The door page stored for offline reloads carries no staff identity (offline door plan F8), so
// the scanner learns the signed-in uid here: from the server while online, and from the list the
// phone already holds when the server cannot be reached. A server that answers 401 or 403 is
// not "offline": it means no uid, and the stored list is not used.
import type { StoredListMeta } from '@/lib/door-offline/store';

export const DOOR_SESSION_URL = '/api/admin/door/session';

export interface SessionUidDeps {
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>;
  readStoredMeta: () => Promise<Pick<StoredListMeta, 'uid'> | null>;
}

export async function resolveSessionUid(deps: SessionUidDeps): Promise<string | null> {
  let response: Response;
  try {
    response = await deps.fetchFn(DOOR_SESSION_URL, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return storedUid(deps); // no network: the list this phone holds names its account
  }
  if (response.status >= 500) return storedUid(deps);
  if (!response.ok) return null;
  const body: unknown = await response.json().catch(() => null);
  if (typeof body === 'object' && body !== null && 'uid' in body) {
    const { uid } = body as { uid: unknown }; // 'uid' in body checked above
    if (typeof uid === 'string' && uid !== '') return uid;
  }
  return null;
}

async function storedUid(deps: SessionUidDeps): Promise<string | null> {
  try {
    return (await deps.readStoredMeta())?.uid ?? null;
  } catch {
    return null;
  }
}
