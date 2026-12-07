// The uid the session route last confirmed. It lives in localStorage, not sessionStorage: a
// killed door tab loses its sessionStorage, and the same staff member reopening offline must still
// be matched to the list this phone holds. It is cleared at every sign-in, at sign-out and when
// the server answers 401 or 403, so a handover to another account never inherits it.
export const CONFIRMED_UID_KEY = 'door-confirmed-uid';
// Bumped on every clear (sign-in, sign-out, login page, 401 or 403). A session answer that began
// before a bump is stale and must not write a uid back: a slow answer for account A can arrive
// after account B signed in from another tab.
export const CONFIRMED_EPOCH_KEY = 'door-confirmed-epoch';

type UidStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): UidStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // storage blocked: nothing is remembered, the page stays online-only offline
  }
}

export function readConfirmedUid(storage: UidStorage | null = defaultStorage()): string | null {
  try {
    return storage?.getItem(CONFIRMED_UID_KEY) ?? null;
  } catch {
    return null;
  }
}

export function readConfirmedEpoch(storage: UidStorage | null = defaultStorage()): number {
  try {
    const value = Number(storage?.getItem(CONFIRMED_EPOCH_KEY) ?? 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

/** Remembers the confirmed uid; null forgets it and bumps the epoch. */
export function writeConfirmedUid(
  uid: string | null,
  storage: UidStorage | null = defaultStorage(),
): void {
  try {
    if (uid === null) {
      storage?.removeItem(CONFIRMED_UID_KEY);
      storage?.setItem(CONFIRMED_EPOCH_KEY, String(readConfirmedEpoch(storage) + 1));
    } else {
      storage?.setItem(CONFIRMED_UID_KEY, uid);
    }
  } catch {
    // storage blocked: the uid simply is not remembered
  }
}
