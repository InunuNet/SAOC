'use client';

import { useRouter } from 'next/navigation';

/**
 * Sign-out flow lifted unchanged from the old AdminNav, now used by AdminPill: the server-side cookie clear must run
 * even if the Firebase client call throws, so it is try/finally, not a bare sequential await.
 * Firebase is imported lazily because AdminPill mounts on every public page and the SDK is only needed on sign-out.
 */
/**
 * Spec B8: signing out removes the downloaded ticket list from this phone. The queue of unsent
 * admissions is NOT touched; it is uploaded after the next sign-in. G8 (a warning before signing
 * out with unsent scans) has no approved wording and is not built.
 */
async function wipeDoorListBestEffort(): Promise<void> {
  try {
    const [{ openIndexedDbStore, deleteDoorDatabase }, { wipeDoorPhoneOnSignOut }] = await Promise.all([
      import('@/lib/door-offline/idb-store'),
      import('@/lib/door-offline/sign-out'),
    ]);
    // G14: no approved wording for a failed wipe; it is logged (no data) and signing out goes on.
    await wipeDoorPhoneOnSignOut({
      store: openIndexedDbStore(),
      deleteDatabase: () => deleteDoorDatabase(),
    });
  } catch (error) {
    // No IndexedDB at all: there is nothing on this phone to wipe.
    console.error('Door sign-out: wipe skipped', {
      operation: 'door sign-out wipe',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * F8: the stored copy of the door page goes with the list, so a signed-out phone that reloads
 * offline finds no page to open. The queue lives in IndexedDB and is not touched here.
 */
async function purgeDoorShellBestEffort(): Promise<void> {
  try {
    const { purgeDoorShell } = await import('@/lib/door-offline/door-shell');
    await purgeDoorShell(typeof caches === 'undefined' ? undefined : caches, Date.now());
  } catch {
    // The module did not load: the server-side redirect on the next online load purges instead.
  }
}

export async function signOutAdmin(): Promise<void> {
  try {
    const [{ getAuth, signOut }, { getFirebaseApp }] = await Promise.all([
      import('firebase/auth'),
      import('@/lib/firebase'),
    ]);
    await signOut(getAuth(getFirebaseApp()));
  } catch (error) {
    console.error('Admin sign-out: Firebase signOut() failed', {
      operation: 'admin sign-out',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
  } finally {
    await wipeDoorListBestEffort();
    await purgeDoorShellBestEffort();
    await fetch('/api/admin/session', { method: 'DELETE' }).catch(() => undefined);
  }
}

export function useAdminSignOut(): () => Promise<void> {
  const router = useRouter();
  return async () => {
    await signOutAdmin();
    router.push('/admin/login');
  };
}
