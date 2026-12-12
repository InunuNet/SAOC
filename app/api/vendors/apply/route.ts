import { NextRequest, NextResponse } from 'next/server';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { createBudgetedMailer } from '@/lib/courtesy-mail-budget';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import {
  VENDOR_APPLY_MAX_ATTEMPTS,
  VENDOR_APPLY_WINDOW_MS,
} from '@/lib/vendor-lockout-limits';
import { isDeclaredLengthWithinLimit, isHoneypotHit, readJsonBodyWithinLimit } from '@/lib/request-guards';
import {
  VENDOR_APPLICATIONS_COLLECTION,
  buildVendorApplication,
  validateVendorApplicationInput,
} from '@/lib/vendor-applications';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { sendVendorApplicationConfirmationEmail } from '@/lib/vendor-application-confirmation';
import { sendVendorApplicationAdminNoticeEmail } from '@/lib/vendor-application-admin-notice';
import type { VendorApplicationDraft } from '@/types/index';
import { mailOriginsFor } from '@/lib/mail-origins';

/**
 * POST /api/vendors/apply -- public, unauthenticated vendor application route (mission
 * vendor-gated-registration-flow F4). Writes a `vendorApplications` doc built by F1's
 * buildVendorApplication(), which forces `status` to the literal 'pending' -- never accepting
 * a caller-supplied status (VendorApplicationDraft structurally excludes it at the type
 * level; this route additionally never assigns anything but 'pending' when writing). See
 * contracts/golden/vendor-gated-registration-flow-f1/README.md.
 *
 * This is the SHORT application, not the full ~90-field registration -- committee review
 * happens here, before any vendor ever sees the full form (app/api/vendors/register/route.ts,
 * unchanged in M1, now gated by F7).
 *
 * G1 (vendor-flow-notifications) -- strictly AFTER the write below commits, fires the
 * vendor-facing "we received your application" confirmation and an admin notice, each
 * independently wrapped in the REAL deliverConfirmationEmailAfterCommit so a failed send never
 * fails this route. See contracts/golden/vendor-flow-notifications/README.md.
 */

const attempts = createAttemptStore(VENDOR_APPLY_WINDOW_MS);

// Cap on the request body: a declared Content-Length over it is refused up front, and the
// bytes actually read are counted as they stream in.
const MAX_BODY_BYTES = 16384;

export async function POST(request: NextRequest): Promise<NextResponse> {
  // The environment comes from the request host only; unknown writes and mails nothing.
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  if (!isDeclaredLengthWithinLimit(request.headers.get('content-length'), MAX_BODY_BYTES)) {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  const ip = rateLimitKeyOrUnknown(request.headers, 'vendor-apply');
  const durable = await consumeDurableRateLimit({
    scope: 'vendor-apply',
    key: ip,
    maxAttempts: VENDOR_APPLY_MAX_ATTEMPTS,
    windowMs: VENDOR_APPLY_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return NextResponse.json(
      { error: 'Too many attempts. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(durable.retryAfterSeconds) } },
    );
  }
  const limit = consumeRateLimit(
    { now: new Date(), ...scopeAttemptsToRequest(attempts) },
    `vendor-apply:${ip}`,
    VENDOR_APPLY_MAX_ATTEMPTS,
    VENDOR_APPLY_WINDOW_MS,
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many attempts. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
  }

  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.reason === 'too-large'
      ? NextResponse.json({ error: 'Request body too large.' }, { status: 413 })
      : NextResponse.json({ error: 'Malformed JSON body.' }, { status: 400 });
  }
  const rawInput = parsed.value;

  // A bot filled the hidden field: answer as if it worked, store and send nothing.
  if (isHoneypotHit(rawInput)) {
    return NextResponse.json({ success: true }, { status: 201 });
  }

  const validation = validateVendorApplicationInput(rawInput);
  if (!validation.valid) {
    return NextResponse.json(
      { error: 'Invalid vendor application submission.', fieldErrors: validation.errors },
      { status: 400 },
    );
  }

  const now = new Date();
  const built = buildVendorApplication(rawInput as VendorApplicationDraft, now);

  try {
    initAdmin();
    const ref = await getFirestore()
      .collection(VENDOR_APPLICATIONS_COLLECTION)
      .add({
        ...built,
        deployEnv: formEnv.deployEnv,
        // Belt-and-braces alongside buildVendorApplication()'s own forced 'pending' -- the
        // literal is repeated here so this write can never regress to persisting anything
        // other than 'pending', even if buildVendorApplication() were ever refactored.
        status: 'pending',
        submittedAt: Timestamp.fromDate(built.submittedAt),
      });

    await deliverConfirmationEmailAfterCommit(
      () =>
        sendVendorApplicationConfirmationEmail(
          {
            businessName: built.businessName,
            contactPersonName: built.contactPersonName,
            contactEmail: built.contactEmail,
            env: formEnv.env,
          },
          { mailer: createBudgetedMailer(formEnv.env, 'courtesy') },
        ),
      (error) => {
        console.error(
          '[vendors/apply/route] Application confirmation email failed (non-fatal):',
          error instanceof Error ? error.message : 'unknown error',
        );
      },
    );

    await deliverConfirmationEmailAfterCommit(
      () =>
        sendVendorApplicationAdminNoticeEmail(
          {
            businessName: built.businessName,
            contactPersonName: built.contactPersonName,
            applicationId: ref.id,
            reviewUrl: `${mailOriginsFor(formEnv.env).saoc}/admin/vendors/applications`,
            env: formEnv.env,
          },
          { mailer: createBudgetedMailer(formEnv.env, 'adminNotice') },
        ),
      (error) => {
        console.error(
          '[vendors/apply/route] Application admin notice email failed (non-fatal):',
          error instanceof Error ? error.message : 'unknown error',
        );
      },
    );

    return NextResponse.json({ success: true, id: ref.id }, { status: 201 });
  } catch (error) {
    console.error(
      '[vendors/apply/route] Failed to save vendor application:',
      error instanceof Error ? error.message : 'unknown error',
    );
    return NextResponse.json(
      { error: 'Failed to save vendor application. Please try again.' },
      { status: 500 },
    );
  }
}
