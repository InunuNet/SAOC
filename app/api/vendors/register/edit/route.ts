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
import {
  MARKETING_ASSET_ALLOWED_MIME_TYPES,
  MARKETING_ASSET_MAX_BYTES,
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
} from '@/lib/vendor-registration-edit-handler';
import { claimEditWindow, releaseEditWindowClaim } from '@/lib/vendor-registration-edit';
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
 * window it needs is the admin's reopening (lib/vendor-registration-edit.ts), claimed once. The
 * stored submission is updated in place; the stand order, payment and locked fields are never
 * touched.
 */
const GENERIC_INVALID_MESSAGE = 'This registration link is no longer valid.';
const MAX_BODY_BYTES = 262144;
const ROUTE_TAG = '[vendors/register/edit/route]';

type BucketLike = ReturnType<ReturnType<typeof getStorage>['bucket']>;

function invalidResponse(): NextResponse {
  return NextResponse.json({ error: GENERIC_INVALID_MESSAGE }, { status: 403 });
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
    for (const [slot, ref] of Object.entries(refs) as Array<
      [keyof typeof VENDOR_EDIT_ASSET_FIELDS, string]
    >) {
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
        !(MARKETING_ASSET_ALLOWED_MIME_TYPES as readonly string[]).includes(contentType)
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
  if (typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) {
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

  const { [VENDOR_REGISTER_FORM_BINDING_FIELD]: formFor, ...submissionInput } =
    parsed.value as Record<string, unknown>;
  if (!isVendorRegisterFormBindingValid(secret, verification.applicationId, formFor)) {
    return NextResponse.json({ error: FORM_SESSION_MISMATCH_ERROR }, { status: 409 });
  }

  initAdmin();
  const db = getFirestore();
  const applicationRef = db.collection(VENDOR_APPLICATIONS_COLLECTION).doc(verification.applicationId);
  const applicationSnapshot = await applicationRef.get();
  if (
    !applicationSnapshot.exists ||
    !formRecordVisibleIn(formEnv.env, applicationSnapshot.data()?.deployEnv)
  ) {
    return invalidResponse();
  }

  const claimed = await claimEditWindow(db, applicationRef, {
    completedAt: Timestamp.fromDate(now),
    expectedGeneration: verification.generation,
    onError: (error) => {
      console.error(ROUTE_TAG, 'Failed to claim the edit window:',
        error instanceof Error ? error.message : 'unknown error');
    },
  });
  if (!claimed) return invalidResponse();

  const release = () =>
    releaseEditWindowClaim(applicationRef, (error) => {
      console.error(ROUTE_TAG, 'Failed to release the edit window claim:',
        error instanceof Error ? error.message : 'unknown error');
    });

  const submissions = db.collection(VENDOR_SUBMISSIONS_COLLECTION);
  const found = await submissions
    .where('applicationId', '==', verification.applicationId)
    .limit(1)
    .get();
  const storedDoc = found.docs[0];
  if (!storedDoc || !formRecordVisibleIn(formEnv.env, storedDoc.data().deployEnv)) {
    await release();
    return invalidResponse();
  }

  const result = await handleVendorRegistrationEdit(submissionInput, {
    now,
    stored: { id: storedDoc.id, data: storedDoc.data() },
    deleteMarker: FieldValue.delete(),
    historyUnion: (entry) =>
      FieldValue.arrayUnion({ at: Timestamp.fromDate(entry.at), changedFields: entry.changedFields }),
    attachMarketingAssets: (submissionId, refs) =>
      promoteStagedAssets(verification.applicationId, submissionId, refs, now),
    discardAssets: (paths) => deleteBestEffort(getStorage().bucket(), paths),
    update: async (submissionId, patch) => {
      await submissions.doc(submissionId).update({ ...patch, lastEditedAt: Timestamp.fromDate(now) });
    },
    sendAdminNotice: (input) =>
      sendVendorEditAdminNoticeEmail({
        ...input,
        env: formEnv.env,
        reviewUrl: `${mailOriginsFor(formEnv.env).saoc}/admin/vendors/${input.vendorSubmissionId}`,
      }),
    onEmailError: (error) => {
      console.error(ROUTE_TAG, 'Post-commit step failed (non-fatal):',
        error instanceof Error ? error.message : 'unknown error');
    },
  });

  if (result.status !== 200) {
    await release();
  } else {
    cookieStore.delete(VENDOR_REGISTRATION_SESSION_COOKIE_NAME);
    await clearStagingPrefix(verification.applicationId);
  }
  return NextResponse.json(result.body, { status: result.status });
}
