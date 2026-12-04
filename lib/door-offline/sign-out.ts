// Sign-out on a door phone (spec B8): the downloaded ticket list leaves the phone, the unsent
// queue does not. Order matters: stop every controller first (so no pull can refill the list),
// then mark the phone signed out (a pull already in flight then writes nothing), then wipe.
import { stopAllDoorControllers } from './controller';
import type { DoorLocalStore } from './store';

export interface SignOutDeps {
  store: DoorLocalStore;
  /** Deletes the whole database; only ever called when the queue was read and is empty. */
  deleteDatabase: () => Promise<void>;
}

export type SignOutWipe = 'wiped' | 'database-deleted' | 'failed';

const WIPE_ATTEMPTS = 2;

async function wipeWithRetry(store: DoorLocalStore): Promise<boolean> {
  for (let attempt = 0; attempt < WIPE_ATTEMPTS; attempt += 1) {
    try {
      await store.wipeList();
      return true;
    } catch {
      // retried once; a second failure falls through to the database delete
    }
  }
  return false;
}

/** True only when the queue was READ and is empty; a read error keeps the database (it may hold unsent scans). */
async function queueIsReadAndEmpty(store: DoorLocalStore): Promise<boolean> {
  try {
    return (await store.queueSize()) === 0;
  } catch {
    return false;
  }
}

/**
 * Never throws and never touches the queue unless it is empty. A failed wipe, or a queue that could not be read, keeps
 * the database and the marker and is reported as `failed` (and logged without data) so the caller can show the G14 gap marker.
 */
export async function wipeDoorPhoneOnSignOut(deps: SignOutDeps): Promise<SignOutWipe> {
  stopAllDoorControllers();
  try {
    await deps.store.setSignedOut(true);
  } catch {
    // The marker is a second line of defence; the wipe below is the main one.
  }
  if (await wipeWithRetry(deps.store)) return 'wiped';
  if (await queueIsReadAndEmpty(deps.store)) {
    try {
      await deps.deleteDatabase();
      return 'database-deleted';
    } catch {
      // fall through to the failure report
    }
  }
  console.error('Door sign-out: the ticket list could not be removed from this phone', {
    operation: 'door sign-out wipe',
  });
  return 'failed';
}
