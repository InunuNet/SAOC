import { getSecret } from '@/lib/secrets';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { deriveVendorStandEarlyBirdCutoffIso } from '@/lib/vendor-stand-pricing';
import { resolveVendorOrderCharge } from '@/lib/vendor-order-charge';
import { formRecordVisibleIn } from '@/lib/deploy-env';
import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { cookies } from 'next/headers';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import {
  FORM_SESSION_MISMATCH_ERROR,
  isVendorRegisterFormBindingValid,
  VENDOR_REGISTER_FORM_BINDING_FIELD,
} from '@/lib/vendor-register-form-binding';
import { sendVendorEmailMismatchNotice } from '@/lib/vendor-email-mismatch-notice';
import { isRegistrationClosedForCreate } from '@/lib/vendor-code-reissue';
import { withVendorApplicationId } from '@/lib/vendor-submission-application';
import { verifyVendorRegistrationToken } from '@/lib/vendor-registration-token';
import { VENDOR_REGISTRATION_SESSION_COOKIE_NAME } from '@/lib/vendor-registration-code-verify-handler';
import {
  claimRegistrationToken,
  releaseRegistrationTokenClaim,
} from '@/lib/vendor-registration-token-claim';
import {
  handleVendorRegistration,
  type VendorRegistrationHandlerResult,
} from '@/lib/vendor-registration-handler';
import {
  createInMemoryVendorRegistrationRateLimitStore,
  VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS,
  VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS,
} from '@/lib/vendor-registration-rate-limit';
import { sendVendorRegistrationConfirmationEmail } from '@/lib/vendor-registration-confirmation';
import { sendVendorSubmissionAdminNoticeEmail } from '@/lib/vendor-submission-admin-notice';
import { mailOriginsFor } from '@/lib/mail-origins';
import { mintVendorStandPaymentToken } from '@/lib/vendor-stand-payment-token';
import { buildStandPaymentLinkRecord } from '@/lib/vendor-stand-payment-link';
import { sendVendorStandPaymentNoticeEmail } from '@/lib/vendor-stand-payment-notice';
import { buildVendorStandPaymentUrl } from '@/lib/vendor-stand-payment-url';
import { getStorage } from 'firebase-admin/storage';
import { MARKETING_ASSET_ALLOWED_MIME_TYPES, MARKETING_ASSET_MAX_BYTES } from '@/lib/vendor-marketing-upload';
import {
  promotedPathFor,
  stagingPathFor,
  STAGING_PREFIX,
  type MarketingAssetRefs,
} from '@/lib/vendor-staged-marketing-assets';

/**
 * POST /api/vendors/register -- gated, single-use vendor submission route (mission
 * vendor-registration F5, gated by vendor-gated-registration-flow F7). See
 * contracts/golden/vendor-f5-register-route/README.md for the original decision record and
 * contracts/golden/vendor-gated-registration-flow-f1/README.md for the F7 gating addition.
 *
 * F7/M1, REPOINTED by F23/M4: this route no longer accepts a vendor-typed token/code in its
 * request body. It instead requires the internal, HttpOnly `vendor_registration_session`
 * cookie (minted by POST /api/vendors/register/verify-code the moment the human-readable code
 * verifies -- see contracts/golden/vendor-gated-registration-flow-m4/README.md's "Migration")
 * and RE-VERIFIES it here, server-side -- never trusting that the page-level check
 * (app/(nos)/national-show/vendors/register/page.tsx) already ran, since a direct POST
 * bypassing the browser must be gated exactly like the page. Every failure mode -- missing
 * cookie, malformed, bad signature, expired, application not found, wrong status, already
 * consumed -- returns the SAME generic message, never a distinguishing error (same fail-closed
 * posture as lib/admin-auth.ts's unenumerated-state handling). F3's HMAC module itself is
 * unchanged by this repointing -- only the transport (cookie, not a body/query field) and the
 * caller (the verify-code route, not the vendor's browser directly) changed. A stateless HMAC
 * token is replayable until expiry by construction, so single-use is enforced by a server-side
 * `registrationTokenConsumedAt` timestamp on the linked VendorApplication doc -- not by the
 * token format.
 *
 * That timestamp is CLAIMED ATOMICALLY, in a `db.runTransaction()` that reads the application,
 * re-checks status/consumed state, and writes the claim in the same transaction -- BEFORE the
 * submission write runs. A read-then-later-write would let two concurrent POSTs with the same
 * token (double-click, browser retry, deliberate replay) both pass the check before either
 * consumed it, and both complete a full vendorSubmissions write. The transaction makes the
 * loser fail at the claim, before any write happens, with the same generic 403 -- never a 500
 * and never a partial submission. Same transactional-claim shape as
 * app/api/tickets/checkout/route.ts's own reserve, and for the same reason; the transaction is
 * opened in lib/vendor-registration-token-claim.ts and NOT around handleVendorRegistration,
 * since Firestore transactions cannot be nested and must not wrap the long, retry-unsafe
 * submission write.
 *
 * If the submission then fails (validation, rate limit, write error) the claim is RELEASED
 * back to null so a legitimate vendor can correct and retry -- a token must not be burnt by a
 * rejected submission. The only residual window is a process death between claim and release,
 * which leaves the token consumed: fail-closed, recoverable only by an operator, and strictly
 * preferable to a replayable token.
 *
 * Every load-bearing property of the underlying F5 write/validate/email flow (no parallel
 * validation, commit-before-email, rate-limit-shields-write, zero authorization meaning, no
 * PII in logs) is still proven against the pure lib/vendor-registration-handler.ts directly,
 * unchanged by F7 -- this route adds a gate in front of that flow, it does not alter it.
 *
 * The in-memory rate-limit store is created once at module scope, so it survives warm
 * invocations only -- not persistent across a cold start or multiple Firebase App Hosting
 * instances. See the golden README's "What this contract does NOT prove".
 */

const rateLimitStore = createInMemoryVendorRegistrationRateLimitStore();

/** Path and upload-time fields on the submission for each marketing slot. */
const ASSET_FIELDS = {
  logo: { path: 'logoPath', uploadedAt: 'logoUploadedAt' },
  'product-photo-1': { path: 'productPhoto1Path', uploadedAt: 'productPhoto1UploadedAt' },
  'product-photo-2': { path: 'productPhoto2Path', uploadedAt: 'productPhoto2UploadedAt' },
  'product-photo-3': { path: 'productPhoto3Path', uploadedAt: 'productPhoto3UploadedAt' },
} as const;

const GENERIC_INVALID_TOKEN_MESSAGE = 'This registration link is no longer valid.';

/*
 * The in-memory rate-limit key is derived from the client address -- a documented best-effort
 * abuse deterrent, not a security boundary. This route has zero auth by design, so there is no
 * stable per-caller identity besides network origin. The leading hops of `x-forwarded-for` are
 * client-supplied and spoofable, so the address comes from rateLimitKeyOrUnknown()
 * (lib/client-ip.ts), which reads the hop Google's front end appended.
 */

function toResponse(result: VendorRegistrationHandlerResult): NextResponse {
  const response = NextResponse.json(result.body, { status: result.status });
  if (result.status === 429 && 'retryAfterMs' in result.body) {
    response.headers.set('Retry-After', String(Math.ceil(result.body.retryAfterMs / 1000)));
  }
  return response;
}

type BucketLike = ReturnType<ReturnType<typeof getStorage>['bucket']>;

async function deleteBestEffort(bucket: BucketLike, paths: string[]): Promise<void> {
  for (const path of paths) {
    try {
      await bucket.file(path).delete({ ignoreNotFound: true });
    } catch (error) {
      console.error(
        '[vendors/register/route] Cleanup of a marketing file failed:',
        path,
        error instanceof Error ? error.name : 'unknown error',
      );
    }
  }
}

/** Removes copies already made for this attempt, then reports the refusal to the handler. */
async function failAttach(bucket: BucketLike, promotedPaths: string[], error: string) {
  await deleteBestEffort(bucket, promotedPaths);
  return { ok: false as const, error };
}

function invalidTokenResponse(): NextResponse {
  return NextResponse.json({ error: GENERIC_INVALID_TOKEN_MESSAGE }, { status: 403 });
}

// Cap on the request body, counted as it streams in (the Content-Length header is not trusted).
const MAX_BODY_BYTES = 262144;

export async function POST(request: NextRequest): Promise<NextResponse> {
  // The environment comes from the request host only. Checked before the token is claimed, so
  // an unknown environment writes and mails nothing and never burns the vendor's one-time link.
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  // Resolved once per request so the unknown-key warning fires at most once.
  const clientKey = rateLimitKeyOrUnknown(request.headers, 'vendor-register');
  const durable = await consumeDurableRateLimit({
    scope: 'vendor-register',
    key: clientKey,
    maxAttempts: VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return NextResponse.json(
      {
        error: 'Too many vendor registration attempts. Please try again later.',
        retryAfterMs: durable.retryAfterSeconds * 1000,
      },
      { status: 429, headers: { 'Retry-After': String(durable.retryAfterSeconds) } },
    );
  }
  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.reason === 'too-large'
      ? NextResponse.json({ error: 'Request body too large.' }, { status: 413 })
      : NextResponse.json({ error: 'Malformed JSON body.' }, { status: 400 });
  }
  const rawBody = parsed.value;

  if (typeof rawBody !== 'object' || rawBody === null) {
    return invalidTokenResponse();
  }

  const vendorSubmissionInput = rawBody as Record<string, unknown>;

  const secret = getSecret('VENDOR_REGISTRATION_TOKEN_SECRET');
  if (!secret) {
    console.error(
      '[vendors/register/route] VENDOR_REGISTRATION_TOKEN_SECRET is unset; refusing all registrations.',
    );
    return invalidTokenResponse();
  }

  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(VENDOR_REGISTRATION_SESSION_COOKIE_NAME)?.value;
  if (!sessionToken) {
    return invalidTokenResponse();
  }

  const now = new Date();
  const verification = verifyVendorRegistrationToken({ token: sessionToken, secret, now });
  if (!verification.ok) {
    return invalidTokenResponse();
  }

  // A session must name the code generation it was minted from. A token without one predates
  // generation binding and cannot be checked against a reissue, so it is refused -- fail
  // closed, same generic response as every other refusal.
  if (verification.generation === null) {
    return invalidTokenResponse();
  }

  // The form must have been rendered for THIS session's application. A tab
  // still holding another vendor's form (the cookie was replaced in a second tab) is refused here,
  // before the token is claimed or anything is written. A missing value is refused the same way.
  const { [VENDOR_REGISTER_FORM_BINDING_FIELD]: formFor, ...submissionInput } = vendorSubmissionInput;
  if (
    !isVendorRegisterFormBindingValid(secret, verification.applicationId, formFor)
  ) {
    return NextResponse.json({ error: FORM_SESSION_MISMATCH_ERROR }, { status: 409 });
  }

  initAdmin();
  const db = getFirestore();
  const applicationRef = db.collection(VENDOR_APPLICATIONS_COLLECTION).doc(verification.applicationId);

  // The session names an application by id. One of the other environment is refused with the
  // same generic response as a bad token, before anything is claimed or written.
  const applicationSnapshot = await applicationRef.get();
  if (!applicationSnapshot.exists || !formRecordVisibleIn(formEnv.env, applicationSnapshot.data()?.deployEnv)) {
    return invalidTokenResponse();
  }
  // A registered application (either stamp), or one reopened for corrections, never gets a new
  // registration: a correction session may only reach /api/vendors/register/edit. Refused before
  // anything is claimed or written; the claim below re-checks it inside its transaction.
  if (isRegistrationClosedForCreate(applicationSnapshot.data() ?? {})) {
    return invalidTokenResponse();
  }

  const claimed = await claimRegistrationToken(db, applicationRef, {
    consumedAt: Timestamp.fromDate(now),
    // Checked inside the claim transaction: a session minted from a code that has since been
    // reissued names a stale generation and is refused before any write happens.
    expectedGeneration: verification.generation,
    onError: (error) => {
      console.error(
        '[vendors/register/route] Failed to claim the registration token:',
        error instanceof Error ? error.message : 'unknown error',
      );
    },
  });
  if (!claimed) {
    return invalidTokenResponse();
  }

  const submissionsCollection = db.collection(VENDOR_SUBMISSIONS_COLLECTION);
  const result = await handleVendorRegistration(submissionInput, {
    now,
    rateLimitKey: `vendor-register-ip:${clientKey}`,
    getPriorAttempts: (key) => rateLimitStore.getPriorAttempts(key),
    recordAttempt: (key, at) => rateLimitStore.recordAttempt(key, at),
    allocateSubmissionId: () => submissionsCollection.doc().id,
    issuePaymentLink: async (submissionId) => {
      const paymentSecret = getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET');
      if (!paymentSecret) {
        console.error(
          '[vendors/register/route] VENDOR_STAND_PAYMENT_TOKEN_SECRET is unset; payment link not issued (registration unaffected).',
        );
        return null;
      }
      const { token, nonce, expiresAt } = mintVendorStandPaymentToken({
        vendorSubmissionId: submissionId,
        secret: paymentSecret,
        now,
      });
      return {
        record: buildStandPaymentLinkRecord({ nonce, issuedAt: now, expiresAt, issuedBy: null }),
        paymentUrl: buildVendorStandPaymentUrl(token, mailOriginsFor(formEnv.env)),
      };
    },
    // Round 1 F6: copy each staged file, create-only, from this application's staging prefix to
    // the new submission's folder. Only refs that matched the strict pattern reach here, and the
    // source is always built under the session's own application id.
    attachMarketingAssets: async (submissionId, refs: MarketingAssetRefs) => {
      const bucket = getStorage().bucket();
      const patch: Record<string, string | Date> = {};
      const promotedPaths: string[] = [];
      try {
        for (const [slot, ref] of Object.entries(refs) as Array<[keyof typeof ASSET_FIELDS, string]>) {
          const source = bucket.file(stagingPathFor(verification.applicationId, ref));
          const [exists] = await source.exists();
          if (!exists) return await failAttach(bucket, promotedPaths, 'a staged file is missing.');
          const [metadata] = await source.getMetadata();
          const size = Number(metadata.size);
          const contentType = String(metadata.contentType ?? '');
          if (
            !Number.isFinite(size) ||
            size <= 0 ||
            size > MARKETING_ASSET_MAX_BYTES ||
            !(MARKETING_ASSET_ALLOWED_MIME_TYPES as readonly string[]).includes(contentType)
          ) {
            return await failAttach(bucket, promotedPaths, 'a staged file is not valid.');
          }
          const target = promotedPathFor(submissionId, ref);
          await source.copy(bucket.file(target), { preconditionOpts: { ifGenerationMatch: 0 } });
          promotedPaths.push(target);
          patch[ASSET_FIELDS[slot].path] = target;
          patch[ASSET_FIELDS[slot].uploadedAt] = now;
        }
      } catch (error) {
        console.error(
          '[vendors/register/route] Failed to promote staged files:',
          error instanceof Error ? error.name : 'unknown error',
        );
        return await failAttach(bucket, promotedPaths, 'the files could not be attached.');
      }
      return { ok: true as const, patch, promotedPaths };
    },
    discardPromotedAssets: async (paths) => {
      await deleteBestEffort(getStorage().bucket(), paths);
    },
    // create(), never set/add: the id was allocated above and a second write under it must fail.
    write: async (submissionId, doc) => {
      await submissionsCollection.doc(submissionId).create({
        ...withVendorApplicationId(doc, verification.applicationId),
        deployEnv: formEnv.deployEnv,
        submittedAt: Timestamp.fromDate(doc.submittedAt),
      });
    },
    sendConfirmationEmail: (input) => sendVendorRegistrationConfirmationEmail({ ...input, env: formEnv.env }),
    sendPaymentLinkEmail: (input) =>
      sendVendorStandPaymentNoticeEmail({ ...input, env: formEnv.env }),
    quoteOrderAmount: async (submission) => {
      const now = new Date();
      const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
      const showWindow = lookupShowWindow(NATIONAL_SHOW_ID);
      const cutoffIso = showWindow
        ? deriveVendorStandEarlyBirdCutoffIso(showWindow.startDate)
        : null;
      const charge = resolveVendorOrderCharge({
        submission,
        requestedBoothSize: null,
        now,
        cutoffIso,
      });
      return charge.ok ? charge.amount : null;
    },
    markPaymentLinkEmailFailed: async (submissionId) => {
      await submissionsCollection.doc(submissionId).update({
        standPaymentLinkEmailFailedAt: Timestamp.fromDate(now),
      });
    },
    applicationEmail: applicationSnapshot.data()?.contactEmail ?? null,
    sendEmailMismatchNotice: (input) =>
      sendVendorEmailMismatchNotice({ ...input, env: formEnv.env }),
    sendAdminNotice: (input) =>
      sendVendorSubmissionAdminNoticeEmail({
        ...input,
        env: formEnv.env,
        reviewUrl: `${mailOriginsFor(formEnv.env).saoc}/admin/vendors`,
      }),
    onEmailError: (error) => {
      console.error(
        '[vendors/register/route] Post-commit step failed (non-fatal):',
        error instanceof Error ? error.message : 'unknown error',
      );
    },
  });

  // The claim above is what enforces single-use. It only needs releasing when the submission
  // did NOT succeed, so a rejected attempt (validation, rate limit) does not burn the vendor's
  // one-time link.
  if (result.status !== 201) {
    await releaseRegistrationTokenClaim(applicationRef, (error) => {
      console.error(
        '[vendors/register/route] Failed to release the registration token claim:',
        error instanceof Error ? error.message : 'unknown error',
      );
    });
  } else {
    // The session cookie's one job is done -- clear it so a stray reload of the (now
    // consumed) register page falls back to the code-entry form instead of a stale cookie
    // lingering for its full 30-minute life. registrationTokenConsumedAt is what actually
    // enforces single-use; this is hygiene, not the security boundary.
    cookieStore.delete(VENDOR_REGISTRATION_SESSION_COOKIE_NAME);
    // The staged files were copied into the submission: drop the staging folder (best effort).
    await clearStagingPrefix(verification.applicationId);
  }

  return toResponse(result);
}

async function clearStagingPrefix(applicationId: string): Promise<void> {
  try {
    await getStorage().bucket().deleteFiles({ prefix: `${STAGING_PREFIX}/${applicationId}/` });
  } catch (error) {
    console.error(
      '[vendors/register/route] Cleanup of the staging folder failed:',
      `${STAGING_PREFIX}/${applicationId}/`,
      error instanceof Error ? error.name : 'unknown error',
    );
  }
}
