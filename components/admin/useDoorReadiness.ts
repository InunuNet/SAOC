'use client';

import { useEffect, useState } from 'react';

import type { DoorState } from '@/lib/door-offline/controller';
import {
  loadedStaticPaths,
  readShellStatus,
  registerDoorShell,
} from '@/lib/door-offline/door-shell';
import { openIndexedDbStore } from '@/lib/door-offline/idb-store';
import { evaluateDoorReadiness, NOT_READY, type DoorReadiness } from '@/lib/door-offline/readiness';

const READINESS_POLL_MS = 15_000;

async function measure(sessionUid: string, state: DoorState): Promise<DoorReadiness> {
  const store = openIndexedDbStore();
  const [shell, meta, queued] = await Promise.all([
    readShellStatus({
      container: navigator.serviceWorker,
      cacheStorage: typeof caches === 'undefined' ? undefined : caches,
      loadedPaths: loadedStaticPaths(performance.getEntriesByType('resource')),
    }),
    store.readState().then((stored) => stored.meta),
    store.queueSize(),
  ]);
  return evaluateDoorReadiness({ shell, meta, sessionUid, state, queued, nowMs: Date.now() });
}

/**
 * Registers the door service worker and keeps the readiness answer current (spec B11). Without a
 * session uid (the fixture pages) it does nothing.
 */
export function useDoorReadiness(sessionUid: string | null, state: DoorState): DoorReadiness {
  const [readiness, setReadiness] = useState<DoorReadiness>(NOT_READY);

  useEffect(() => {
    if (sessionUid === null) return;
    void registerDoorShell(
      'serviceWorker' in navigator ? navigator.serviceWorker : undefined,
      process.env.NODE_ENV === 'production',
      {
        fetchFn: (input, init) => fetch(input, init),
        cacheStorage: typeof caches === 'undefined' ? undefined : caches,
      },
    );
  }, [sessionUid]);

  useEffect(() => {
    if (sessionUid === null) return undefined;
    let cancelled = false;
    const run = (): void => {
      measure(sessionUid, state)
        .then((next) => {
          if (!cancelled) setReadiness(next);
        })
        .catch(() => {
          if (!cancelled) setReadiness(NOT_READY); // storage unreadable: not ready
        });
    };
    run();
    const timer = setInterval(run, READINESS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionUid, state]);

  return readiness;
}
