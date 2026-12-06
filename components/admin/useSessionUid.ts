'use client';

import { useEffect, useState } from 'react';

import { openIndexedDbStore } from '@/lib/door-offline/idb-store';
import { resolveSessionUid } from '@/lib/door-offline/session-uid';

/**
 * The staff uid for the offline scanner. `given` (fixture pages and tests) wins; with `hydrate`
 * the uid is fetched online or read from the stored list when it matches the uid the server confirmed this session. Null until known, and for good when
 * the page cannot say (the page then stays online-only).
 */
const CONFIRMED_UID_KEY = 'door-confirmed-uid';

function readConfirmedUid(): string | null {
  try {
    return window.sessionStorage.getItem(CONFIRMED_UID_KEY);
  } catch {
    return null; // storage blocked: nothing is confirmed, the page stays online-only offline
  }
}

function writeConfirmedUid(uid: string | null): void {
  try {
    if (uid === null) window.sessionStorage.removeItem(CONFIRMED_UID_KEY);
    else window.sessionStorage.setItem(CONFIRMED_UID_KEY, uid);
  } catch {
    // storage blocked: the uid simply is not remembered
  }
}

export function useSessionUid(given: string | undefined, hydrate: boolean): string | null {
  const [fetched, setFetched] = useState<string | null>(null);
  useEffect(() => {
    if (given !== undefined || !hydrate) return undefined;
    let live = true;
    void resolveSessionUid({
      fetchFn: (input, init) => fetch(input, init),
      readStoredMeta: () => openIndexedDbStore().readState().then((state) => state.meta),
      readConfirmedUid,
      writeConfirmedUid,
    }).then((uid) => {
      if (live) setFetched(uid);
    });
    return () => {
      live = false;
    };
  }, [given, hydrate]);
  return given ?? fetched;
}
