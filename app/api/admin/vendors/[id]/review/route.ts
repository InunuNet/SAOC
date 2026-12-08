import { getSecret } from '@/lib/secrets';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { NextRequest, NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { decideVendorStatusTransition, type VendorReviewAction } from '@/lib/vendor-review';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { sendVendorApprovalConfirmationEmail } from '@/lib/vendor-approval-confirmation';
import { mintVendorStandPaymentToken } from '@/lib/vendor-stand-payment-token';
import { buildStandPaymentLinkRecord } from '@/lib/vendor-stand-payment-link';
import { sendVendorStandPaymentNoticeEmail } from '@/lib/vendor-stand-payment-notice';
import type { VendorSubmissionStatus } from '@/types/index';
import { mailOriginsFor } from '@/lib/mail-origins';
import { buildVendorStandPaymentUrl } from '@/lib/vendor-stand-payment-url';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { commitReviewTransition } from '@/lib/admin-review-transaction';
import { approvalEmailNotice } from '@/lib/vendor-review-email-notice';
import { invalidAdminBodyResponse, readAdminJsonObject } from '@/lib/admin-json-body';

/**
 * POST /api/admin/vendors/[id]/review -- admin-only status-transition action (mission
 * vendor-registration F6), extended by F8 to send the vendor approval confirmation email
 * strictly after the status-transition write commits, ONLY for the 'approve' action. Same
 * getAdminSession-then-hasCapability gate as app/api/admin/vendors/route.ts, wired
 * identically. The REAL decideVendorStatusTransition() (lib/vendor-review.ts, F6) is the ONLY
 * place the submitted/under-review/approved/rejected machine is evaluated -- never
 * reimplemented here. ref.update(decision.patch) is used -- a full-document overwrite is
 * never used -- so the 3-key patch can only ever ADD to the document, never wipe the other 31
 * submitted fields. See contracts/golden/vendor-f6-review-workflow/README.md and
 * contracts/golden/vendor-f8-approval-email/README.md.
 *
 * M3/F28 -- extends the 'approve' action with a SECOND, equally non-blocking post-commit step:
 * mint a stand-payment token (lib/vendor-stand-payment-token.ts) and send
 * emails/VendorStandPaymentReady.tsx. Deliberately NOT fail-closed the way M1's application
 * token mint is -- the submission's 'approved' status is already committed by the time this
 * runs, and gating THAT commit on the payment-token secret would wrongly couple two
 * independent decisions. See the M3 golden README's "Approval triggers the mint".
 */
const VALID_ACTIONS: readonly VendorReviewAction[] = ['start-review', 'approve', 'reject'];

interface ReviewRequestBody {
  action?: unknown;
}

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

  const parsedBody = await readAdminJsonObject(request);
  if (!parsedBody.ok) return invalidAdminBodyResponse();
  const body: ReviewRequestBody = parsedBody.body;

  if (typeof body.action !== 'string' || !VALID_ACTIONS.includes(body.action as VendorReviewAction)) {
    return NextResponse.json({ error: 'Invalid action.' }, { status: 400 });
  }

  const reviewerEmail = session.decodedToken.email;
  if (!reviewerEmail) {
    // Every real admin session already requires a verified email (isAdminToken) -- fail
    // closed rather than attribute a review decision to nobody.
    console.error('[admin/vendors/review] Admin session has no email; refusing to attribute a review.');
    return NextResponse.json({ error: 'Unable to attribute this review.' }, { status: 500 });
  }

  const db = getFirestore(initAdmin());
  const ref = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(id);
  const snapshot = await ref.get();
  if (!snapshot.exists || !formRecordVisibleToRequest(request, snapshot.data())) {
    return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
  }

  const currentStatus = snapshot.data()?.status as VendorSubmissionStatus;
  const decision = decideVendorStatusTransition({
    currentStatus,
    action: body.action as VendorReviewAction,
    reviewerEmail,
    now,
  });

  if (!decision.ok) {
    return NextResponse.json({ error: decision.error }, { status: 409 });
  }

  try {
    // Round 2 BUG 17: re-read and re-decide inside the write's own transaction, so a second
    // admin acting at the same moment is refused rather than sending a second set of emails.
    const outcome = await commitReviewTransition(db, ref, (fresh) =>
      decideVendorStatusTransition({
        currentStatus: fresh.status as VendorSubmissionStatus,
        action: body.action as VendorReviewAction,
        reviewerEmail,
        now,
      }),
    );
    if (outcome.kind === 'not-found') {
      return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
    }
    if (outcome.kind === 'refused') {
      return NextResponse.json({ error: outcome.error }, { status: 409 });
    }

    let approvalEmailsDelivered = true;
    if (body.action === 'approve') {
      const data = outcome.data;
      await deliverConfirmationEmailAfterCommit(
        () =>
          sendVendorApprovalConfirmationEmail({
            env: hostContextOfHeaders(request.headers).env,
            businessName: data.businessName,
            contactPersonName: data.contactPersonName,
            contactEmail: data.contactEmail,
            boothNumber: data.boothNumber ?? null,
            boothType: data.boothType ?? null,
            staffPerDay: data.staffPerDay ?? null,
            staffCountSetupDay: data.staffCountSetupDay ?? null,
            staffCountDay1: data.staffCountDay1 ?? null,
            staffCountDay2: data.staffCountDay2 ?? null,
            staffCountDay3: data.staffCountDay3 ?? null,
            staffCountBreakdownDay: data.staffCountBreakdownDay ?? null,
            powerRequired: data.powerRequired,
            waterRequired: data.waterRequired ?? null,
            loadInSlot: data.loadInSlot ?? null,
            loadOutSlot: data.loadOutSlot ?? null,
          }),
        (error) => {
          approvalEmailsDelivered = false;
          console.error(
            '[admin/vendors/review] Failed to send approval confirmation email:',
            error instanceof Error ? error.message : 'unknown error',
          );
        },
      );

      // M3/F28 -- second, independent post-commit step. A missing secret or a mailer failure
      // here is logged and non-fatal: the approval write above already committed and must
      // never be rolled back or hidden behind an error because this follow-on step failed. An
      // operator can always recover a lost/failed send via
      // POST /api/admin/vendors/[id]/resend-payment-link.
      const paymentTokenSecret = getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET');
      if (!paymentTokenSecret) {
        approvalEmailsDelivered = false;
        console.error(
          '[admin/vendors/review] VENDOR_STAND_PAYMENT_TOKEN_SECRET is unset; stand-payment link not sent (approval unaffected).',
        );
      } else {
        await deliverConfirmationEmailAfterCommit(
          async () => {
            const { token, nonce, expiresAt } = mintVendorStandPaymentToken({
              vendorSubmissionId: id,
              secret: paymentTokenSecret,
              now,
            });
            // SEC-22 (D1): record the link before it is emailed; it supersedes any link minted
            // earlier. A failed write rejects here, so no email goes and the admin is told to use
            // "Get new payment link".
            await ref.update({
              standPaymentLink: buildStandPaymentLinkRecord({
                nonce,
                issuedAt: now,
                expiresAt,
                issuedBy: reviewerEmail,
              }),
            });
            return sendVendorStandPaymentNoticeEmail({
              env: hostContextOfHeaders(request.headers).env,
              businessName: data.businessName,
              contactPersonName: data.contactPersonName,
              contactEmail: data.contactEmail,
              paymentUrl: buildVendorStandPaymentUrl(
                token,
                mailOriginsFor(hostContextOfHeaders(request.headers).env),
              ),
            });
          },
          (error) => {
            approvalEmailsDelivered = false;
            console.error(
              '[admin/vendors/review] Failed to send stand-payment link email:',
              error instanceof Error ? error.message : 'unknown error',
            );
          },
        );
      }
    }

    return NextResponse.json({
      success: true,
      status: decision.patch.status,
      ...approvalEmailNotice(approvalEmailsDelivered),
    });
  } catch (error) {
    console.error(
      '[admin/vendors/review] Failed to apply status transition:',
      error instanceof Error ? error.message : 'unknown error',
    );
    return NextResponse.json({ error: 'Failed to update vendor submission.' }, { status: 500 });
  }
}
