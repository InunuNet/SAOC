import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import type { DecodedIdToken } from 'firebase-admin/auth';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { ADMIN_PATH_HEADER, adminLoginUrlFor } from '@/lib/admin-login-redirect';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import type { Capability } from '@/lib/admin-roles';
import { checkinTestingOnForCapability } from '@/lib/checkin-testing/request';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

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
 * Capabilities whose existing enforcement point uses adminHasCapability(), the legacy no-roles
 * fallback (lib/admin-capability-gate.ts:19, the four data routes):
 *   - scan-checkin       app/api/admin/checkin/route.ts
 *   - search-buyers      app/api/admin/tickets/route.ts
 *   - export-buyer-data  app/api/admin/export-csv/route.ts and newsletter/export-csv/route.ts
 *   - view-admin-dashboard  no route or gate used a capability before this guard: the dashboard
 *     only needed a session, so a no-roles admin (every admin until the roles migration runs)
 *     keeps seeing it. Strict here would lock every current admin out of /admin.
 * Every other capability is strict, exactly as its existing gate is:
 *   - review-vendor-applications  app/admin/(shell)/vendors/layout.tsx, vendors/[id]/page.tsx
 *   - manage-payment-settings     app/admin/(shell)/payments/layout.tsx
 * A no-roles admin is therefore denied the vendor and payment pages, as before.
 */
const LEGACY_FALLBACK_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'scan-checkin',
  'search-buyers',
  'export-buyer-data',
  'view-admin-dashboard',
]);

/** The capability check the existing gate for `capability` runs; see the mapping above. */
export async function pageCapabilityAllowed(
  decodedToken: DecodedIdToken,
  capability: Capability,
): Promise<boolean> {
  if (LEGACY_FALLBACK_CAPABILITIES.has(capability)) {
    return adminHasCapability(decodedToken, capability);
  }
  return strictCapabilityAllowed(decodedToken, capability);
}

/**
 * The strict check (no legacy no-roles fallback) the vendor, payment and newsletter-unsubscribe
 * routes run. A page uses it to show a control only to someone the matching route will accept,
 * even when the page itself admitted them through the legacy fallback.
 */
export async function strictCapabilityAllowed(
  decodedToken: DecodedIdToken,
  capability: Capability,
): Promise<boolean> {
  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  const checkinTestingOn = await checkinTestingOnForCapability(capability, now);
  return hasCapability(decodedToken, NATIONAL_SHOW_ID, capability, {
    now,
    lookupShowWindow,
    checkinTestingOn,
  });
}

/** Login URL for a signed-out visitor, keeping the requested /admin page as `next`. */
export async function signedOutLoginUrl(
  readPathHeader: () => Promise<string | null> = async () => (await headers()).get(ADMIN_PATH_HEADER),
): Promise<string> {
  return adminLoginUrlFor(await readPathHeader());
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
    redirect(await signedOutLoginUrl());
  }
  const allowed = capability === undefined || (await pageCapabilityAllowed(session.decodedToken, capability));
  const canScanCheckin =
    !allowed && (await pageCapabilityAllowed(session.decodedToken, 'scan-checkin'));
  const outcome = decideAdminPageOutcome({ signedIn: true, allowed, canScanCheckin, requested: capability });
  if (outcome === 'door') redirect('/admin/door');
  if (outcome === 'not-found') notFound();
  return session;
}
