'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  DoorController,
  stopAllDoorControllers,
  type DoorState,
  type ScanOutcome,
} from '@/lib/door-offline/controller';
import { openIndexedDbStore } from '@/lib/door-offline/idb-store';
import { listenForSignedOut } from '@/lib/door-offline/session-broadcast';
import { browserSignedOutEnv, runSignedOutEffects } from '@/lib/door-offline/signed-out-effects';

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
  offlineOff: false,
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
  const signedOutRef = useRef(false);

  // Another tab reached the login page: this account's session is over. Stop the controller, drop
  // what the page holds of the list, show the signed-out state and answer scans with "sign in".
  useEffect(
    () =>
      listenForSignedOut(() => {
        signedOutRef.current = true;
        stopAllDoorControllers();
        controllerRef.current = null;
        setState({ ...INITIAL, signInNeeded: true });
      }),
    [],
  );

  useEffect(() => {
    if (sessionUid === null) return undefined;
    signedOutRef.current = false;
    let controller: DoorController;
    try {
      controller = new DoorController({
        store: openIndexedDbStore(),
        fetchImpl: (input, init) => fetch(input, init),
        now: () => Date.now(),
        sessionUid,
        newId: () => crypto.randomUUID(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>), // handle came from setTimer above
        requestPersistence,
        onSignedOut: () => runSignedOutEffects(browserSignedOutEnv()),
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
    if (signedOutRef.current) return Promise.resolve({ via: 'none', reason: 'sign-in' });
    const controller = controllerRef.current;
    if (controller === null) return Promise.resolve(null);
    return controller.scan(rawScan);
  }, []);

  return { state, scan: sessionUid === null ? null : scan };
}
