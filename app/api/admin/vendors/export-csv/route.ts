import type { NextRequest } from 'next/server';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { formRecordVisibleIn, paymentRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { VENDOR_STAND_ORDERS_COLLECTION } from '@/lib/vendor-stand-orders';
import { handleVendorSubmissionsExport, type VendorCsvRow } from '@/lib/vendor-submissions-csv';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';

// Firestore must only be read at request time, never during the build.
export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/vendors/export-csv: every vendor registration of this environment as a CSV
 * (round 1, F7). Personal data, so it needs BOTH review-vendor-applications and
 * export-buyer-data; an unknown environment is refused before any Firestore read. Read only.
 */
async function hasBothCapabilities(decodedToken: DecodedIdToken, env: DeployEnv): Promise<boolean> {
  if (env === 'unknown') return false;
  return (
    (await adminHasCapability(decodedToken, 'review-vendor-applications')) &&
    (await adminHasCapability(decodedToken, 'export-buyer-data'))
  );
}

// Oldest first. A stand order is joined only when it belongs to the same environment.
async function loadRows(env: DeployEnv): Promise<VendorCsvRow[]> {
  const db = getFirestore(initAdmin());
  const [submissions, orders] = await Promise.all([
    db.collection(VENDOR_SUBMISSIONS_COLLECTION).orderBy('submittedAt', 'asc').get(),
    db.collection(VENDOR_STAND_ORDERS_COLLECTION).get(),
  ]);
  const orderById = new Map<string, Record<string, unknown>>();
  for (const doc of orders.docs) {
    const data = doc.data();
    if (paymentRecordVisibleIn(env, data.issuedInTestMode)) orderById.set(doc.id, data);
  }
  return submissions.docs
    .filter((doc) => formRecordVisibleIn(env, doc.data().deployEnv))
    .map((doc) => ({ id: doc.id, data: doc.data(), standOrder: orderById.get(doc.id) ?? null }));
}

export async function GET(request: NextRequest) {
  const { env } = hostContextOfHeaders(request.headers);
  const result = await handleVendorSubmissionsExport({
    getSession: getAdminSession,
    hasCapabilities: (decodedToken) => hasBothCapabilities(decodedToken, env),
    loadRows: () => loadRows(env),
  });
  return new Response(result.body, { status: result.status, headers: result.headers });
}
