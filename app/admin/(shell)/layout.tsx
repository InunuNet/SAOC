import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { AdminPill } from '@/components/admin/AdminPill';
import { AdminShell } from '@/components/admin/shell/AdminShell';
import { DOOR_PAGE_PATH } from '@/lib/door-offline/door-shell';
import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { ADMIN_PATH_HEADER, adminLoginUrlFor } from '@/lib/admin-login-redirect';
import { fetchPendingApplicationCount } from '@/lib/admin-dashboard';
import { requestHostContext } from '@/lib/request-deploy-env';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

// Every admin surface except /admin/login lives in this route group, so one layout supplies the
// sidebar shell. There is deliberately no app/admin/layout.tsx: it would also wrap /admin/login,
// which must keep its own public chrome. This layout redirects an unauthenticated visitor, and
// each subtree (door, vendors, settings) still runs its own gate. The capability booleans it
// resolves are presentation only: they decide which nav rows to show, never what is allowed.
export const dynamic = 'force-dynamic';

export default async function AdminShellLayout({ children }: { children: React.ReactNode }) {
  const session = await getAdminSession();
  const requestedPath = (await headers()).get(ADMIN_PATH_HEADER);
  if (!session.ok) {
    // Keep the page they asked for (door staff land back on the scanner after sign-in).
    redirect(adminLoginUrlFor(requestedPath));
  }
  // The door service worker stores this document for offline reloads, so the door page carries
  // no staff identity at all (spec F8): the e-mail is left out here and the uid is fetched online.
  const shellEmail = requestedPath === DOOR_PAGE_PATH ? '' : (session.decodedToken.email ?? '');

  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  const canReviewVendors = hasCapability(
    session.decodedToken,
    NATIONAL_SHOW_ID,
    'review-vendor-applications',
    { now, lookupShowWindow }
  );
  const canManagePaymentSettings = hasCapability(
    session.decodedToken,
    NATIONAL_SHOW_ID,
    'manage-payment-settings',
    { now, lookupShowWindow }
  );
  const canViewPlantEntries = hasCapability(
    session.decodedToken,
    NATIONAL_SHOW_ID,
    'view-plant-entries',
    { now, lookupShowWindow }
  );
  const pendingCount = canReviewVendors ? await fetchPendingApplicationCount((await requestHostContext()).env) : null;

  return (
    <>
      <AdminShell
        email={shellEmail}
        canReviewVendors={canReviewVendors}
        canManagePaymentSettings={canManagePaymentSettings}
        canViewPlantEntries={canViewPlantEntries}
        pendingCount={pendingCount}
      >
        {children}
      </AdminShell>
      <AdminPill verifiedAdmin />
    </>
  );
}
