// The list wipe with one retry, shared by explicit sign-out (sign-out.ts) and the controller's
// signed-out path (controller.ts). sign-out.ts imports controller.ts, so the loop lives here.
import type { DoorLocalStore } from './store';

const WIPE_ATTEMPTS = 2;

/** True when the list was wiped; a failure is retried once and a second failure returns false. */
export async function wipeWithRetry(store: Pick<DoorLocalStore, 'wipeList'>): Promise<boolean> {
  for (let attempt = 0; attempt < WIPE_ATTEMPTS; attempt += 1) {
    try {
      await store.wipeList();
      return true;
    } catch {
      // retried once; a second failure is reported by the caller
    }
  }
  return false;
}
