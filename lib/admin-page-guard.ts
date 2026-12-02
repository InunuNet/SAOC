import { notFound, redirect } from 'next/navigation';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import type { Capability } from '@/lib/admin-roles';

type SignedInSession = Extract<Awaited<ReturnType<typeof getAdminSession>>, { ok: true }>;

export type AdminPageOutcome = 'allow' | 'login' | 'door' | 'not-found';

/**
 * The decision, kept pure so it can be unit tested. A denied admin is never redirected to a page
 * that can deny them again: /admin (the dashboard) needs view-admin-dashboard and would loop for
 * door-staff. A denied admin who can scan goes to /admin/door, which only needs scan-checkin; a
 * denied request for the door itself, or from anyone who cannot scan, is a 404.
 */
export function decideAdminPageOutcome(input: {
  signedIn: boolean;
  allowed: boolean;
  canScanCheckin: boolean;
  requested: Capability | undefined;
}): AdminPageOutcome {
  if (!input.signedIn) return 'login';
  if (input.allowed) return 'allow';
  if (input.canScanCheckin && input.requested !== 'scan-checkin') return 'door';
  return 'not-found';
}

/**
 * Page-level admin authorisation. A Next layout is not re-run on every client navigation, and a
 * forged RSC request can skip it, so every /admin page calls this as its first await, before any
 * data is read. With no capability it requires only a signed-in admin session (settings). It
 * returns the verified session so the page need not look it up again.
 */
export async function requireAdminPage(capability?: Capability): Promise<SignedInSession> {
  const session = await getAdminSession();
  if (!session.ok) {
    redirect('/admin/login');
  }
  const allowed = capability === undefined || (await adminHasCapability(session.decodedToken, capability));
  const canScanCheckin =
    !allowed && (await adminHasCapability(session.decodedToken, 'scan-checkin'));
  const outcome = decideAdminPageOutcome({ signedIn: true, allowed, canScanCheckin, requested: capability });
  if (outcome === 'door') redirect('/admin/door');
  if (outcome === 'not-found') notFound();
  return session;
}
