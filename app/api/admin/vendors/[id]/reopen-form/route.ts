import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, getFirestore, Timestamp, type DocumentData } from 'firebase-admin/firestore';

import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { initAdmin } from '@/lib/firebase-admin';
import { mailOriginsFor } from '@/lib/mail-origins';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { getSecret } from '@/lib/secrets';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import { decideReopen, decideReopenLink, REOPEN_OTHER_SITE_ERROR } from '@/lib/vendor-code-reissue';
import { sendVendorFormReopenedEmail } from '@/lib/vendor-form-reopened-email';
import {
  generateVendorRegistrationCodeId,
  normalizeVendorCodeName,
  VENDOR_REGISTRATION_CODE_DEFAULT_TTL_MS,
} from '@/lib/vendor-registration-code';
import { buildVendorRegistrationLink } from '@/lib/vendor-registration-link';
import {
  findApplicationForSubmission,
} from '@/lib/vendor-submission-application';
import { serializeVendorSubmission } from '@/lib/firestore-serialization';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';

/**
 * POST /api/admin/vendors/[id]/reopen-form -- an admin reopens a registered vendor's form so the
 * vendor can correct their details ([id] is the vendor submission id). Same gate as the code
 * reissue. Mints a fresh code and bumps the code generation (so every older session is revoked),
 * marks the window open bound to THIS submission (refused when the application is already linked to
 * another one), and emails the vendor the new link. The vendor's one correction then closes the
 * window again (POST /api/vendors/register/edit).
 */
const EMAIL_FAILED_MESSAGE =
  'The form was reopened, but the email to the vendor could not be sent. Please send them the new code yourself.';
const ROUTE_TAG = '[admin/vendors/reopen-form]';
const SUBMISSION_NOT_FOUND_MESSAGE = 'Vendor registration not found.';
/** Enough to see whether any OTHER submission already holds this application's id. */
const LINKED_SUBMISSIONS_PROBE_LIMIT = 2;

type ReopenOutcome =
  | { kind: 'not-found' }
  | { kind: 'submission-not-found' }
  | { kind: 'refused'; error: string }
  | { kind: 'committed'; data: DocumentData };

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const session = await getAdminSession();
  if (!session.ok) {
    const status = session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403;
    return NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status });
  }
  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  if (
    !hasCapability(session.decodedToken, NATIONAL_SHOW_ID, 'review-vendor-applications', {
      now,
      lookupShowWindow,
    })
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { id } = await params;
  const db = getFirestore(initAdmin());
  const submissionRef = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(id);
  const submissionSnapshot = await submissionRef.get();
  if (!submissionSnapshot.exists || !formRecordVisibleToRequest(request, submissionSnapshot.data())) {
    return NextResponse.json({ error: SUBMISSION_NOT_FOUND_MESSAGE }, { status: 404 });
  }
  const application = await findApplicationForSubmission(
    db,
    serializeVendorSubmission(submissionSnapshot.id, submissionSnapshot.data() ?? {}),
  );
  if (!application) {
    return NextResponse.json(
      { error: 'No application is linked to this registration, so it cannot be reopened.' },
      { status: 409 },
    );
  }
  // The match is already limited to the submission's environment; this request must see it too.
  if (!formRecordVisibleToRequest(request, application)) {
    return NextResponse.json({ error: REOPEN_OTHER_SITE_ERROR }, { status: 409 });
  }
  const applicationRef = db.collection(VENDOR_APPLICATIONS_COLLECTION).doc(application.id);

  if (!getSecret('VENDOR_REGISTRATION_TOKEN_SECRET')) {
    console.error(ROUTE_TAG, 'VENDOR_REGISTRATION_TOKEN_SECRET is unset; reopen refused.');
    return NextResponse.json(
      { error: 'Cannot reopen the form: the registration secret is not configured. Nothing was changed.' },
      { status: 503 },
    );
  }
  const registrationCodeNameSlug = normalizeVendorCodeName(String(application.businessName ?? ''));
  if (!registrationCodeNameSlug) {
    return NextResponse.json(
      { error: 'Cannot reopen the form: the business name has no letters or digits. Nothing was changed.' },
      { status: 409 },
    );
  }

  const registrationCodeId = generateVendorRegistrationCodeId();
  const expiresAt = new Date(now.getTime() + VENDOR_REGISTRATION_CODE_DEFAULT_TTL_MS);

  const reopenPatch = {
    registrationCodeId,
    registrationCodeNameSlug,
    registrationCodeIssuedAt: Timestamp.fromDate(now),
    registrationCodeExpiresAt: Timestamp.fromDate(expiresAt),
    registrationCodeFailedAttempts: 0,
    registrationCodeFailedAttemptTimes: [],
    registrationCodeDailyFailureTimes: [],
    registrationCodeLockedAt: null,
    registrationCodeGeneration: FieldValue.increment(1),
    editReopenedAt: Timestamp.fromDate(now),
    editReopenedBy: session.decodedToken.email ?? null,
    editCompletedAt: null,
    // The vendor's correction is written to this exact document and no other.
    editSubmissionId: submissionRef.id,
  };
  const linkedQuery = db
    .collection(VENDOR_SUBMISSIONS_COLLECTION)
    .where('applicationId', '==', application.id)
    .limit(LINKED_SUBMISSIONS_PROBE_LIMIT);

  let committed: ReopenOutcome;
  try {
    committed = await db.runTransaction(async (transaction): Promise<ReopenOutcome> => {
      const applicationFresh = await transaction.get(applicationRef);
      if (!applicationFresh.exists) return { kind: 'not-found' };
      const submissionFresh = await transaction.get(submissionRef);
      if (!submissionFresh.exists) return { kind: 'submission-not-found' };
      const linked = await transaction.get(linkedQuery);
      const data = applicationFresh.data() ?? {};
      const decision = decideReopen(data, reopenPatch);
      if (!decision.ok) return { kind: 'refused', error: decision.error };
      const link = decideReopenLink({
        submissionId: submissionRef.id,
        submissionApplicationId: submissionFresh.data()?.applicationId,
        applicationId: application.id,
        linkedSubmissionIds: linked.docs.map((doc) => doc.id),
        submissionDeployEnv: submissionFresh.data()?.deployEnv,
        applicationDeployEnv: data.deployEnv,
      });
      if (!link.ok) return { kind: 'refused', error: link.error };
      transaction.update(applicationRef, reopenPatch);
      // A submission that predates applicationId was matched by email and name: link it now,
      // in the same commit, so the edit can check the document still belongs to this application.
      if (link.stampApplicationId) transaction.update(submissionRef, { applicationId: application.id });
      return { kind: 'committed', data };
    });
  } catch (error) {
    console.error(ROUTE_TAG, 'Failed to reopen the form:',
      error instanceof Error ? error.message : 'unknown error');
    return NextResponse.json({ error: 'Failed to reopen the form.' }, { status: 500 });
  }
  if (committed.kind === 'not-found') {
    return NextResponse.json({ error: 'Vendor application not found.' }, { status: 404 });
  }
  if (committed.kind === 'submission-not-found') {
    return NextResponse.json({ error: SUBMISSION_NOT_FOUND_MESSAGE }, { status: 404 });
  }
  if (committed.kind === 'refused') {
    return NextResponse.json({ error: committed.error }, { status: 409 });
  }

  const data = committed.data;
  const env = hostContextOfHeaders(request.headers).env;
  const contactEmail = typeof data.contactEmail === 'string' ? data.contactEmail.trim() : '';
  let emailSent = false;
  if (contactEmail) {
    await deliverConfirmationEmailAfterCommit(
      async () => {
        await sendVendorFormReopenedEmail({
          env,
          businessName: String(data.businessName ?? ''),
          contactPersonName: String(data.contactPersonName ?? ''),
          contactEmail,
          registrationCode: registrationCodeId,
          registrationLink: buildVendorRegistrationLink(
            data.businessName,
            registrationCodeId,
            mailOriginsFor(env),
          ),
        });
        emailSent = true;
      },
      (error) => {
        console.error(ROUTE_TAG, 'Failed to send the reopened-form email:',
          error instanceof Error ? error.message : 'unknown error');
      },
    );
  }

  return NextResponse.json({
    success: true,
    emailSent,
    ...(emailSent ? {} : { emailError: EMAIL_FAILED_MESSAGE }),
  });
}
