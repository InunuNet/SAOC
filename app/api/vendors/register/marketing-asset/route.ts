import { randomBytes } from 'node:crypto';

import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

import { formRecordVisibleIn } from '@/lib/deploy-env';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { getStorageBucketName, initAdmin } from '@/lib/firebase-admin';
import { base64BodyLimitBytes, readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getSecret } from '@/lib/secrets';
import { FILE_CONTENT_MISMATCH_ERROR, leadingBytes, matchesDeclaredMime } from '@/lib/upload-sniff';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import { MARKETING_ASSET_MAX_BYTES } from '@/lib/vendor-marketing-upload';
import { VENDOR_REGISTRATION_SESSION_COOKIE_NAME } from '@/lib/vendor-registration-code-verify-handler';
import { isRegistrationClosedForCreate } from '@/lib/vendor-code-reissue';
import { isEditWindowOpen } from '@/lib/vendor-registration-edit';
import { verifyVendorRegistrationToken } from '@/lib/vendor-registration-token';
import {
  MAX_STAGED_OBJECTS_PER_APPLICATION,
  planStagedMarketingAsset,
  STAGING_PREFIX,
} from '@/lib/vendor-staged-marketing-assets';

/**
 * POST /api/vendors/register/marketing-asset -- stages one logo or product photo for a vendor who
 * is still filling in the registration form (round 1 F6, ADR-4). PUBLIC WRITE: it is gated by the
 * same HttpOnly `vendor_registration_session` cookie as the register route, so only a vendor with
 * an approved, unconsumed application can stage anything, and every object lands under that
 * application's own prefix. The register create promotes the staged files to the submission.
 *
 * Guard order is load-bearing: environment, durable rate limit, bounded body, session, validation,
 * per-application cap, create-only write. A refused caller never has its body parsed past the cap.
 */

const RATE_LIMIT_SCOPE = 'vendor-register-asset';
const RATE_LIMIT_MAX_ATTEMPTS = 30;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const MAX_BODY_BYTES = base64BodyLimitBytes(MARKETING_ASSET_MAX_BYTES);
const GENERIC_INVALID_SESSION_MESSAGE = 'This registration link is no longer valid.';

interface StagedAssetBody {
  assetSlot?: unknown;
  fileName?: unknown;
  mimeType?: unknown;
  sizeBytes?: unknown;
  fileBase64?: unknown;
}

function invalidSessionResponse(): NextResponse {
  return NextResponse.json({ error: GENERIC_INVALID_SESSION_MESSAGE }, { status: 403 });
}

function registrationGeneration(data: Record<string, unknown> | undefined): number {
  const raw = data?.['registrationCodeGeneration'];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();

  const clientKey = rateLimitKeyOrUnknown(request.headers, RATE_LIMIT_SCOPE);
  const durable = await consumeDurableRateLimit({
    scope: RATE_LIMIT_SCOPE,
    key: clientKey,
    maxAttempts: RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: RATE_LIMIT_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return NextResponse.json(
      {
        error: 'Too many uploads. Please try again later.',
        retryAfterMs: durable.retryAfterSeconds * 1000,
      },
      { status: 429, headers: { 'Retry-After': String(durable.retryAfterSeconds) } },
    );
  }

  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok && parsed.reason === 'too-large') {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }
  // Untrusted JSON; every field is typeof-checked below.
  const body = parsed.value as StagedAssetBody;

  const secret = getSecret('VENDOR_REGISTRATION_TOKEN_SECRET');
  if (!secret) {
    console.error('[vendors/register/marketing-asset] token secret is unset; refusing all uploads.');
    return invalidSessionResponse();
  }
  const sessionToken = (await cookies()).get(VENDOR_REGISTRATION_SESSION_COOKIE_NAME)?.value;
  if (!sessionToken) return invalidSessionResponse();
  const verification = verifyVendorRegistrationToken({ token: sessionToken, secret, now: new Date() });
  if (!verification.ok || verification.generation === null) return invalidSessionResponse();

  if (!getStorageBucketName()) {
    console.error('[vendors/register/marketing-asset] Storage bucket not configured; upload refused.');
    return NextResponse.json({ error: 'File upload is temporarily unavailable.' }, { status: 500 });
  }

  const app = initAdmin();
  const applicationSnapshot = await getFirestore(app)
    .collection(VENDOR_APPLICATIONS_COLLECTION)
    .doc(verification.applicationId)
    .get();
  const application = applicationSnapshot.data();
  if (
    !applicationSnapshot.exists ||
    application?.['status'] !== 'approved' ||
    // A registered vendor may stage files only while an admin's reopening is open (edit mode).
    (isRegistrationClosedForCreate(application ?? {}) &&
      !isEditWindowOpen(application, verification.generation)) ||
    registrationGeneration(application) !== verification.generation ||
    !formRecordVisibleIn(formEnv.env, application?.['deployEnv'])
  ) {
    return invalidSessionResponse();
  }

  const fileBase64 = typeof body.fileBase64 === 'string' ? body.fileBase64 : '';
  const mimeType = typeof body.mimeType === 'string' ? body.mimeType : '';
  const plan = planStagedMarketingAsset({
    applicationId: verification.applicationId,
    assetSlot: typeof body.assetSlot === 'string' ? body.assetSlot : '',
    fileName: typeof body.fileName === 'string' ? body.fileName : '',
    mimeType,
    sizeBytes: typeof body.sizeBytes === 'number' ? body.sizeBytes : -1,
    revision: randomBytes(16).toString('hex'),
  });
  if (!plan.ok) return NextResponse.json({ error: plan.error }, { status: 400 });

  const bytes = Buffer.from(fileBase64, 'base64');
  if (bytes.length !== body.sizeBytes || bytes.length > MARKETING_ASSET_MAX_BYTES) {
    return NextResponse.json({ error: 'File size does not match the declared size.' }, { status: 400 });
  }
  if (!matchesDeclaredMime(leadingBytes(fileBase64), mimeType)) {
    return NextResponse.json({ error: FILE_CONTENT_MISMATCH_ERROR }, { status: 400 });
  }

  const bucket = getStorage(app).bucket();
  const [existing] = await bucket.getFiles({
    prefix: `${STAGING_PREFIX}/${verification.applicationId}/`,
    maxResults: MAX_STAGED_OBJECTS_PER_APPLICATION,
  });
  if (existing.length >= MAX_STAGED_OBJECTS_PER_APPLICATION) {
    return NextResponse.json({ error: 'Too many uploads. Please try again later.' }, { status: 429 });
  }

  try {
    // ifGenerationMatch 0: create only, never replace an existing object.
    await bucket
      .file(plan.stagingPath)
      .save(bytes, { contentType: mimeType, resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
  } catch (error) {
    console.error(
      '[vendors/register/marketing-asset] staging write failed:',
      error instanceof Error ? error.name : 'unknown error',
    );
    return NextResponse.json({ error: 'Failed to save the file. Please try again.' }, { status: 500 });
  }
  return NextResponse.json({ ref: plan.ref }, { status: 201 });
}
