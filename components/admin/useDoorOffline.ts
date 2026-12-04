'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { DoorController, type DoorState, type ScanOutcome } from '@/lib/door-offline/controller';
import { openIndexedDbStore } from '@/lib/door-offline/idb-store';

const INITIAL: DoorState = {
  mode: 'online',
  queued: 0,
  lastSyncAt: null,
  grantExpiresAt: null,
  listReady: false,
  storageFailure: null,
  notPersistent: false,
  signInNeeded: false,
  clockWarning: false,
};

async function requestPersistence(): Promise<boolean> {
  // Spec B10: ask the browser not to evict the list and the queue.
  return (await navigator.storage?.persist?.()) ?? false;
}

/**
 * Starts the offline controller for this page. Without a session uid (the fixture pages) or
 * without IndexedDB it returns no `scan`, and the page keeps its original online-only path.
 */
export function useDoorOffline(sessionUid: string | null): {
  state: DoorState;
  /** Resolves null when there is no controller (no IndexedDB): the page then asks online alone. */
  scan: ((rawScan: string) => Promise<ScanOutcome | null>) | null;
} {
  const [state, setState] = useState<DoorState>(INITIAL);
  const controllerRef = useRef<DoorController | null>(null);

  useEffect(() => {
    if (sessionUid === null) return undefined;
    let controller: DoorController;
    try {
      controller = new DoorController({
        store: openIndexedDbStore(),
        fetchImpl: (input, init) => fetch(input, init),
        now: () => Date.now(),
        sessionUid,
        newId: () => crypto.randomUUID(),
        monotonic: () => performance.now(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>), // handle came from setTimer above
        requestPersistence,
      });
    } catch {
      return undefined; // no IndexedDB: the page stays online-only
    }
    controllerRef.current = controller;
    const unsubscribe = controller.subscribe(setState);
    void controller.start();
    return () => {
      unsubscribe();
      controller.stop();
      controllerRef.current = null;
    };
  }, [sessionUid]);

  const scan = useCallback((rawScan: string): Promise<ScanOutcome | null> => {
    const controller = controllerRef.current;
    if (controller === null) return Promise.resolve(null);
    return controller.scan(rawScan);
  }, []);

  return { state, scan: sessionUid === null ? null : scan };
}
