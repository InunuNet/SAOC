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
    const { openIndexedDbStore } = await import('@/lib/door-offline/idb-store');
    await openIndexedDbStore().wipeList();
  } catch {
    // No IndexedDB or a failed wipe: the list is useless to another account anyway (uid check).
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
