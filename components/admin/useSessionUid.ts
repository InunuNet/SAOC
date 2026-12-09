'use client';

import { useEffect, useState } from 'react';

import { readConfirmedEpoch, readConfirmedUid, writeConfirmedUid } from '@/lib/door-offline/confirmed-uid';
import { openIndexedDbStore } from '@/lib/door-offline/idb-store';
import { resolveSessionUid } from '@/lib/door-offline/session-uid';
import { bindShellAccountInBrowser } from '@/lib/door-offline/shell-account';
import { browserSignedOutEnv, runSignedOutEffects } from '@/lib/door-offline/signed-out-effects';

/**
 * The staff uid for the offline scanner. `given` (fixture pages and tests) wins; with `hydrate`
 * the uid is fetched online or read from the stored list when it matches the uid the server confirmed (kept in localStorage, so it survives a killed tab). Null until known, and for good when
 * the page cannot say (the page then stays online-only).
 */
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
      readEpoch: readConfirmedEpoch,
      // Another sign-in or sign-out bumps the epoch; an answer older than that binds nothing.
      onConfirmed: (uid) => {
        const epoch = readConfirmedEpoch();
        void bindShellAccountInBrowser(uid, () => readConfirmedEpoch() === epoch);
      },
      onRefused: () => void runSignedOutEffects(browserSignedOutEnv()),
    }).then((uid) => {
      if (live) setFetched(uid);
    });
    return () => {
      live = false;
    };
  }, [given, hydrate]);
  return given ?? fetched;
}
