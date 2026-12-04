import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { handlePlantEntryExport } from '@/lib/plant-entry-export';
import { fetchRegisterRows } from '@/lib/plant-entry-register-store';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

// The register download. A GET that changes nothing; refusals match the vendor and buyer exports.
// handlePlantEntryExport sets Cache-Control: no-store on every response, refusals included.
// Strict capability check, no legacy no-roles fallback, exactly as the page's guard does it.
export const dynamic = 'force-dynamic';

export async function GET() {
  return handlePlantEntryExport({
    getSession: getAdminSession,
    hasCapability: async (token) => {
      const now = new Date();
      const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
      return hasCapability(token, NATIONAL_SHOW_ID, 'view-plant-entries', { now, lookupShowWindow });
    },
    loadRows: () => fetchRegisterRows(getFirestore(initAdmin())),
  });
}
