// What every signed-out path does besides wiping the list: forget the confirmed uid, purge the
// stored door shell (which also clears the account marker) and tell the other tabs. Used by the
// controller on a 401/403 and by the session route refusal; explicit sign-out and the login page
// already do the same steps inline. Never throws; the steps are independent, so one failing does
// not skip the others.
import { writeConfirmedUid } from './confirmed-uid';
import { purgeDoorShell } from './door-shell';
import { announceSignedOut } from './session-broadcast';

export interface SignedOutEnv {
  clearConfirmedUid: () => void;
  purgeShell: () => Promise<void>;
  announce: () => void;
}

export function browserSignedOutEnv(): SignedOutEnv {
  return {
    clearConfirmedUid: () => writeConfirmedUid(null),
    purgeShell: () => purgeDoorShell(typeof caches === 'undefined' ? undefined : caches, Date.now()),
    announce: () => announceSignedOut(),
  };
}

function logFailure(step: string, error: unknown): void {
  console.error('Door signed-out effects: a step failed', {
    operation: step,
    exceptionType: error instanceof Error ? error.name : typeof error,
  });
}

export async function runSignedOutEffects(env: SignedOutEnv): Promise<void> {
  try {
    env.clearConfirmedUid();
  } catch (error) {
    logFailure('clear confirmed uid', error);
  }
  try {
    await env.purgeShell();
  } catch (error) {
    logFailure('purge door shell', error);
  }
  try {
    env.announce();
  } catch (error) {
    logFailure('announce signed out', error);
  }
}
