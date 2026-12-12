import type { Firestore } from 'firebase-admin/firestore';

import { formRecordsShareEnv } from '@/lib/deploy-env';
import { serializeVendorApplication } from '@/lib/firestore-serialization';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import type { VendorApplication, VendorSubmission } from '@/types/index';

function normalise(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Stamps the verified application id onto a submission document at write time. The id comes
 * from the signed registration session, never from the request body (buildVendorSubmission
 * does not copy it from input).
 */
export function withVendorApplicationId<T extends object>(
  doc: T,
  applicationId: string,
): T & { applicationId: string } {
  return { ...doc, applicationId };
}

/**
 * The application that authorised a submission. A stored applicationId is authoritative; only
 * submissions that predate it fall back to a best-effort match on contact email and
 * normalised business name, where exactly one match counts and zero or several return null.
 * Either way the application must belong to the submission's environment (live or beta).
 */
export async function findApplicationForSubmission(
  db: Firestore,
  submission: VendorSubmission,
): Promise<VendorApplication | null> {
  const applications = db.collection(VENDOR_APPLICATIONS_COLLECTION);

  if (typeof submission.applicationId === 'string' && submission.applicationId !== '') {
    const linked = await applications.doc(submission.applicationId).get();
    if (linked.exists) {
      const application = serializeVendorApplication(linked.id, linked.data() ?? {});
      // A link across environments (a live record naming a beta application) is never followed.
      return formRecordsShareEnv(application.deployEnv, submission.deployEnv) ? application : null;
    }
  }

  const normalisedName = normalise(submission.businessName);
  if (
    typeof submission.contactEmail !== 'string' ||
    submission.contactEmail.trim() === '' ||
    normalisedName === ''
  ) {
    return null;
  }
  const snapshot = await applications.where('contactEmail', '==', submission.contactEmail).get();

  const matches = snapshot.docs
    .map((doc) => serializeVendorApplication(doc.id, doc.data()))
    .filter((application) => normalise(application.businessName) === normalisedName)
    // Only an application of the submission's own environment (live with live, beta with beta).
    .filter((application) => formRecordsShareEnv(application.deployEnv, submission.deployEnv));

  return matches.length === 1 ? matches[0] : null;
}
