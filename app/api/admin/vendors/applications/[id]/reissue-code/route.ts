import { getSecret } from '@/lib/secrets';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { mailOriginsFor } from '@/lib/mail-origins';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { sendVendorApprovalConfirmationEmail } from '@/lib/vendor-approval-confirmation';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import { requestOrigins } from '@/lib/request-origins';
import { buildVendorRegistrationLink } from '@/lib/vendor-registration-link';
import {
  generateVendorRegistrationCodeId,
  normalizeVendorCodeName,
  VENDOR_REGISTRATION_CODE_DEFAULT_TTL_MS,
} from '@/lib/vendor-registration-code';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { commitReviewTransition } from '@/lib/admin-review-transaction';
import {
  decideReissue,
  isRegistrationConsumed,
  REISSUE_NOT_APPROVED_ERROR,
  REISSUE_REGISTERED_ERROR,
} from '@/lib/vendor-code-reissue';

/**
 * POST /api/admin/vendors/applications/[id]/reissue-code -- mission
 * vendor-gated-registration-flow, M4/F25. Same getAdminSession()-then-hasCapability gate as the
 * existing review route (no new capability invented). See
 * contracts/golden/vendor-gated-registration-flow-m4/README.md's "Reissue, not unlock" for the
 * full decision record.
 *
 * ONE operator action covers both "vendor is locked out" and "vendor lost the email" --
 * available any time status === 'approved', NOT conditioned on registrationCodeLockedAt being
 * set. Always: mints a fresh registrationCodeId, resets registrationCodeFailedAttempts to 0,
 * clears registrationCodeLockedAt, refreshes registrationCodeIssuedAt/registrationCodeExpiresAt
 * -- a single additive ref.update() patch, never a full-document overwrite. There is
 * deliberately no separate "unlock" action.
 *
 * It ALSO bumps registrationCodeGeneration, which is what makes a reissue an actual
 * revocation of any session already minted from the previous code -- see the field's comment
 * in the patch below.
 *
 * After the write commits, the vendor is emailed the new code and link with the SAME
 * approval email the original approval sent (sendVendorApprovalConfirmationEmail). A send
 * failure never undoes the reissue: the response still has success: true, with emailSent: false
 * and an emailError the admin UI shows, so the operator can pass the code on by hand.
 */
const REISSUE_EMAIL_FAILED_MESSAGE =
  'The code was reissued, but the email to the vendor could not be sent. Please send them the new code yourself.';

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
  if (!hasCapability(session.decodedToken, NATIONAL_SHOW_ID, 'review-vendor-applications', { now, lookupShowWindow })) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { id } = await params;

  const db = getFirestore(initAdmin());
  const ref = db.collection(VENDOR_APPLICATIONS_COLLECTION).doc(id);
  const snapshot = await ref.get();
  if (!snapshot.exists || !formRecordVisibleToRequest(request, snapshot.data())) {
    return NextResponse.json({ error: 'Vendor application not found.' }, { status: 404 });
  }

  const data = snapshot.data() ?? {};
  if (data.status !== 'approved') {
    return NextResponse.json(
      { error: REISSUE_NOT_APPROVED_ERROR },
      { status: 409 },
    );
  }

  // Round 2 BUG 6: a vendor who has already registered must not get a second code.
  if (isRegistrationConsumed(data)) {
    return NextResponse.json({ error: REISSUE_REGISTERED_ERROR }, { status: 409 });
  }

  // Same two redemption preconditions the approval route checks before it commits, applied here
  // for the same reason: a reissue is what an operator reaches for when something has ALREADY
  // gone wrong for a vendor, so minting a code that can never be redeemed fails at the worst
  // possible moment. Both refuse before the single ref.update(), leaving the application's
  // existing code, lockout state and generation exactly as they were.
  if (!getSecret('VENDOR_REGISTRATION_TOKEN_SECRET')) {
    console.error(
      '[admin/vendors/applications/reissue-code] VENDOR_REGISTRATION_TOKEN_SECRET is unset; reissue refused (application unchanged).',
    );
    return NextResponse.json(
      {
        error:
          'Cannot reissue a code: VENDOR_REGISTRATION_TOKEN_SECRET is not configured, so the new code could never be redeemed. The application is unchanged.',
      },
      { status: 503 },
    );
  }

  const registrationCodeId = generateVendorRegistrationCodeId();
  const registrationCodeNameSlug = normalizeVendorCodeName(String(data.businessName ?? ''));
  const registrationCodeExpiresAt = new Date(now.getTime() + VENDOR_REGISTRATION_CODE_DEFAULT_TTL_MS);

  // normalizeVendorCodeName strips everything outside [a-z0-9], so a business name that is
  // entirely non-Latin or punctuation -- or a document with no businessName -- normalises to
  // the empty string, and the verify-time equality lookup on this slug could never match any
  // realistic typed name.
  if (!registrationCodeNameSlug) {
    console.error(
      '[admin/vendors/applications/reissue-code] Business name normalises to an empty code slug; reissue refused (application unchanged).',
    );
    return NextResponse.json(
      {
        error:
          'Cannot reissue a code: this business name contains no letters or digits, so the new code could never be matched to it. Correct the business name first. The application is unchanged.',
      },
      { status: 409 },
    );
  }

  // Round 2 BUG 6: read, decide and write in ONE transaction, so a registration claim committing
  // after the early reads above is seen and refused. Nothing with a side effect runs inside it.
  let committed: Awaited<ReturnType<typeof commitReviewTransition>>;
  try {
    committed = await commitReviewTransition(db, ref, (fresh) =>
      decideReissue(fresh, {
        registrationCodeId,
        registrationCodeNameSlug,
        registrationCodeIssuedAt: Timestamp.fromDate(now),
        registrationCodeExpiresAt: Timestamp.fromDate(registrationCodeExpiresAt),
        registrationCodeFailedAttempts: 0,
        registrationCodeFailedAttemptTimes: [],
        registrationCodeDailyFailureTimes: [],
        registrationCodeLockedAt: null,
        // M4 fix pass -- REVOCATION, not just re-issuance. Bumping the generation invalidates
        // every vendor_registration_session cookie already minted against the OLD code: those
        // sessions carry the old generation in their signed payload and are refused by both the
        // register page's gate and POST /api/vendors/register's claim. Without this, a code
        // reissued precisely because it leaked or was being guessed left the holder of an
        // outstanding session with up to 30 more minutes of access.
        registrationCodeGeneration: FieldValue.increment(1),
      }),
    );
  } catch (error) {
    console.error(
      '[admin/vendors/applications/reissue-code] Failed to reissue a registration code:',
      error instanceof Error ? error.message : 'unknown error',
    );
    return NextResponse.json({ error: 'Failed to reissue a registration code.' }, { status: 500 });
  }
  if (committed.kind === 'not-found') {
    return NextResponse.json({ error: 'Vendor application not found.' }, { status: 404 });
  }
  if (committed.kind === 'refused') {
    return NextResponse.json({ error: committed.error }, { status: 409 });
  }
  const committedData = committed.data;

  let emailSent = false;
  const contactEmail = typeof committedData.contactEmail === 'string' ? committedData.contactEmail.trim() : '';
  if (contactEmail) {
    await deliverConfirmationEmailAfterCommit(
      async () => {
        await sendVendorApprovalConfirmationEmail({
          env: hostContextOfHeaders(request.headers).env,
          businessName: String(committedData.businessName ?? ''),
          contactPersonName: String(committedData.contactPersonName ?? ''),
          contactEmail,
          registrationCode: registrationCodeId,
          registrationLink: buildVendorRegistrationLink(
            committedData.businessName,
            registrationCodeId,
            mailOriginsFor(hostContextOfHeaders(request.headers).env),
          ),
        });
        emailSent = true;
      },
      (error) => {
        console.error(
          '[admin/vendors/applications/reissue-code] Failed to send reissued-code email:',
          error instanceof Error ? error.message : 'unknown error',
        );
      },
    );
  }

  return NextResponse.json({
    success: true,
    registrationCodeId,
    emailSent,
    ...(emailSent ? {} : { emailError: REISSUE_EMAIL_FAILED_MESSAGE }),
  });
}
