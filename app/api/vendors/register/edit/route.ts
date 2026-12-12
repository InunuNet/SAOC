import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { formRecordVisibleIn } from '@/lib/deploy-env';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { initAdmin } from '@/lib/firebase-admin';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { mailOriginsFor } from '@/lib/mail-origins';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getSecret } from '@/lib/secrets';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import { sendVendorEditAdminNoticeEmail } from '@/lib/vendor-edit-admin-notice';
import { sendVendorEmailMismatchNotice } from '@/lib/vendor-email-mismatch-notice';
import {
  MARKETING_ASSET_ALLOWED_MIME_TYPES,
  MARKETING_ASSET_MAX_BYTES,
  MARKETING_ASSET_SLOTS,
} from '@/lib/vendor-marketing-upload';
import {
  FORM_SESSION_MISMATCH_ERROR,
  isVendorRegisterFormBindingValid,
  VENDOR_REGISTER_FORM_BINDING_FIELD,
} from '@/lib/vendor-register-form-binding';
import { VENDOR_REGISTRATION_SESSION_COOKIE_NAME } from '@/lib/vendor-registration-code-verify-handler';
import {
  handleVendorRegistrationEdit,
  VENDOR_EDIT_ASSET_FIELDS,
  VENDOR_EDIT_INVALID_LINK_MESSAGE,
} from '@/lib/vendor-registration-edit-handler';
import {
  boundEditSubmissionId,
  commitVendorEdit,
  isBoundSubmissionUsable,
  isEditWindowOpen,
} from '@/lib/vendor-registration-edit';
import { verifyVendorRegistrationToken } from '@/lib/vendor-registration-token';
import {
  VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS,
  VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS,
} from '@/lib/vendor-registration-rate-limit';
import {
  promotedPathFor,
  stagingPathFor,
  STAGING_PREFIX,
  type MarketingAssetRefs,
} from '@/lib/vendor-staged-marketing-assets';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';

/**
 * POST /api/vendors/register/edit -- a registered vendor correcting their details after an admin
 * reopened the form. Same session cookie and form binding as the first registration, but the
 * window it needs is the admin's reopening (lib/vendor-registration-edit.ts). The window check, the
 * update of the exact submission the admin reopened and the window's close are one transaction.
 * Only allowlisted fields are written; the stand order, payment and locked fields never are.
 */
const MAX_BODY_BYTES = 262144;
const ROUTE_TAG = '[vendors/register/edit/route]';

type BucketLike = ReturnType<ReturnType<typeof getStorage>['bucket']>;

function invalidResponse(): NextResponse {
  return NextResponse.json({ error: VENDOR_EDIT_INVALID_LINK_MESSAGE }, { status: 403 });
}

async function deleteBestEffort(bucket: BucketLike, paths: string[]): Promise<void> {
  for (const path of paths) {
    try {
      await bucket.file(path).delete({ ignoreNotFound: true });
    } catch (error) {
      console.error(ROUTE_TAG, 'Cleanup of a marketing file failed:', path,
        error instanceof Error ? error.name : 'unknown error');
    }
  }
}

async function failAttach(bucket: BucketLike, promotedPaths: string[], error: string) {
  await deleteBestEffort(bucket, promotedPaths);
  return { ok: false as const, error };
}

async function promoteStagedAssets(
  applicationId: string,
  submissionId: string,
  refs: MarketingAssetRefs,
  now: Date,
) {
  const bucket = getStorage().bucket();
  const patch: Record<string, string | Date> = {};
  const promotedPaths: string[] = [];
  try {
    for (const slot of MARKETING_ASSET_SLOTS) {
      const ref = refs[slot];
      if (ref === undefined) continue;
      const source = bucket.file(stagingPathFor(applicationId, ref));
      const [exists] = await source.exists();
      if (!exists) return await failAttach(bucket, promotedPaths, 'a staged file is missing.');
      const [metadata] = await source.getMetadata();
      const size = Number(metadata.size);
      const contentType = String(metadata.contentType ?? '');
      if (
        !Number.isFinite(size) ||
        size <= 0 ||
        size > MARKETING_ASSET_MAX_BYTES ||
        !MARKETING_ASSET_ALLOWED_MIME_TYPES.some((allowed) => allowed === contentType)
      ) {
        return await failAttach(bucket, promotedPaths, 'a staged file is not valid.');
      }
      const target = promotedPathFor(submissionId, ref);
      await source.copy(bucket.file(target), { preconditionOpts: { ifGenerationMatch: 0 } });
      promotedPaths.push(target);
      patch[VENDOR_EDIT_ASSET_FIELDS[slot].path] = target;
      patch[VENDOR_EDIT_ASSET_FIELDS[slot].uploadedAt] = now;
    }
  } catch (error) {
    console.error(ROUTE_TAG, 'Failed to promote staged files:',
      error instanceof Error ? error.name : 'unknown error');
    return await failAttach(bucket, promotedPaths, 'the files could not be attached.');
  }
  return { ok: true as const, patch, promotedPaths };
}

async function clearStagingPrefix(applicationId: string): Promise<void> {
  try {
    await getStorage().bucket().deleteFiles({ prefix: `${STAGING_PREFIX}/${applicationId}/` });
  } catch (error) {
    console.error(ROUTE_TAG, 'Cleanup of the staging folder failed:',
      error instanceof Error ? error.name : 'unknown error');
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();

  const clientKey = rateLimitKeyOrUnknown(request.headers, 'vendor-register-edit');
  const durable = await consumeDurableRateLimit({
    scope: 'vendor-register-edit',
    key: clientKey,
    maxAttempts: VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return NextResponse.json(
      {
        error: 'Too many attempts. Please try again later.',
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
  const body = parsed.value;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return invalidResponse();
  }

  const secret = getSecret('VENDOR_REGISTRATION_TOKEN_SECRET');
  if (!secret) {
    console.error(ROUTE_TAG, 'VENDOR_REGISTRATION_TOKEN_SECRET is unset; refusing all edits.');
    return invalidResponse();
  }
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(VENDOR_REGISTRATION_SESSION_COOKIE_NAME)?.value;
  if (!sessionToken) return invalidResponse();

  const now = new Date();
  const verification = verifyVendorRegistrationToken({ token: sessionToken, secret, now });
  if (!verification.ok || verification.generation === null) return invalidResponse();

  const submissionInput: Record<string, unknown> = Object.fromEntries(
    Object.entries(body).filter(([key]) => key !== VENDOR_REGISTER_FORM_BINDING_FIELD),
  );
  const formFor: unknown = Object.entries(body).find(
    ([key]) => key === VENDOR_REGISTER_FORM_BINDING_FIELD,
  )?.[1];
  if (!isVendorRegisterFormBindingValid(secret, verification.applicationId, formFor)) {
    return NextResponse.json({ error: FORM_SESSION_MISMATCH_ERROR }, { status: 409 });
  }

  initAdmin();
  const db = getFirestore();
  const applicationRef = db.collection(VENDOR_APPLICATIONS_COLLECTION).doc(verification.applicationId);
  const applicationSnapshot = await applicationRef.get();
  const application = applicationSnapshot.data();
  // An early, cheap refusal; the commit re-checks all of this inside its transaction.
  if (
    !applicationSnapshot.exists ||
    !formRecordVisibleIn(formEnv.env, application?.deployEnv) ||
    !isEditWindowOpen(application, verification.generation)
  ) {
    return invalidResponse();
  }
  const boundSubmissionId = boundEditSubmissionId(application);
  if (boundSubmissionId === null) return invalidResponse();

  // The exact submission the admin reopened, never a lookup by applicationId.
  const submissions = db.collection(VENDOR_SUBMISSIONS_COLLECTION);
  const storedSnapshot = await submissions.doc(boundSubmissionId).get();
  const storedData = storedSnapshot.exists ? storedSnapshot.data() : undefined;
  if (
    !storedData ||
    !isBoundSubmissionUsable({
      env: formEnv.env,
      applicationId: verification.applicationId,
      application,
      submission: storedData,
    })
  ) {
    return invalidResponse();
  }

  const generation = verification.generation;
  const result = await handleVendorRegistrationEdit(submissionInput, {
    now,
    stored: { id: storedSnapshot.id, data: storedData },
    deleteMarker: FieldValue.delete(),
    historyUnion: (entry) =>
      FieldValue.arrayUnion({ at: Timestamp.fromDate(entry.at), changedFields: entry.changedFields }),
    editedAt: Timestamp.fromDate(now),
    attachMarketingAssets: (submissionId, refs) =>
      promoteStagedAssets(verification.applicationId, submissionId, refs, now),
    discardAssets: (paths) => deleteBestEffort(getStorage().bucket(), paths),
    commit: async (plan) => {
      try {
        return await commitVendorEdit(db, {
          applicationRef,
          applicationId: verification.applicationId,
          expectedGeneration: generation,
          completedAt: Timestamp.fromDate(now),
          submissionRefFor: (submissionId) => submissions.doc(submissionId),
          env: formEnv.env,
          plan,
        });
      } catch (error) {
        console.error(ROUTE_TAG, 'Failed to commit the correction:',
          error instanceof Error ? error.name : 'unknown error');
        throw error;
      }
    },
    sendAdminNotice: (input) =>
      sendVendorEditAdminNoticeEmail({
        ...input,
        env: formEnv.env,
        reviewUrl: `${mailOriginsFor(formEnv.env).saoc}/admin/vendors/${input.vendorSubmissionId}`,
      }),
    sendEmailMismatchNotice: (input) => sendVendorEmailMismatchNotice({ ...input, env: formEnv.env }),
    onEmailError: (error) => {
      console.error(ROUTE_TAG, 'Post-commit step failed (non-fatal):',
        error instanceof Error ? error.name : 'unknown error');
    },
  });

  if (result.status === 200) {
    cookieStore.delete(VENDOR_REGISTRATION_SESSION_COOKIE_NAME);
    await clearStagingPrefix(verification.applicationId);
  }
  return NextResponse.json(result.body, { status: result.status });
}
