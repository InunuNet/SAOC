import { redirect } from 'next/navigation';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import type { Capability } from '@/lib/admin-roles';

/**
 * Page-level admin authorisation. A Next layout is not re-run on every client navigation, and a
 * forged RSC request can skip it, so every /admin page that reads privileged data calls this as
 * its first statement. No session redirects to the login page; a signed-in admin without the
 * capability is sent to /admin, the same outcome the subtree layouts give.
 */
export async function requireAdminPage(capability: Capability): Promise<void> {
  const session = await getAdminSession();
  if (!session.ok) {
    redirect('/admin/login');
  }
  if (!(await adminHasCapability(session.decodedToken, capability))) {
    redirect('/admin');
  }
}
