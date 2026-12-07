// Sign-out on a door phone (spec B8, R7): the downloaded ticket list leaves the phone, the unsent
// queue does not. Order matters: stop every controller first (so no pull can refill the list),
// then set the one signed-out marker (a pull already in flight then writes nothing), then wipe.
// The database itself is never deleted: the queue, marks, key parameters and device id stay.
import { writeConfirmedUid } from './confirmed-uid';
import { stopAllDoorControllers } from './controller';
import type { DoorLocalStore } from './store';

export interface SignOutDeps {
  store: DoorLocalStore;
}

export type SignOutWipe = 'wiped' | 'failed';

const WIPE_ATTEMPTS = 2;

async function wipeWithRetry(store: DoorLocalStore): Promise<boolean> {
  for (let attempt = 0; attempt < WIPE_ATTEMPTS; attempt += 1) {
    try {
      await store.wipeList();
      return true;
    } catch {
      // retried once; a second failure is reported as `failed`
    }
  }
  return false;
}

/**
 * Never throws and never touches the queue. A failed wipe keeps the marker (the list reads as
 * absent) and is reported as `failed` (logged without data); the next door page start wipes again.
 */
export async function wipeDoorPhoneOnSignOut(deps: SignOutDeps): Promise<SignOutWipe> {
  stopAllDoorControllers();
  writeConfirmedUid(null); // the signed-out phone confirms no account
  try {
    await deps.store.setSignedOut();
  } catch {
    // The marker is a second line of defence; the wipe below is the main one.
  }
  if (await wipeWithRetry(deps.store)) return 'wiped';
  console.error('Door sign-out: the ticket list could not be removed from this phone', {
    operation: 'door sign-out wipe',
  });
  return 'failed';
}
