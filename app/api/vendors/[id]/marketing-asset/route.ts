import { NextRequest, NextResponse } from 'next/server';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

import { rateLimitKeyFromHeaders } from '@/lib/client-ip';
import { getSecret } from '@/lib/secrets';
import { authoriseVendorUpload } from '@/lib/vendor-upload-gate';
import { getStorageBucketName, initAdmin } from '@/lib/firebase-admin';
import { VENDOR_SUBMISSIONS_COLLECTION, isUploadLockedStatus } from '@/lib/vendor-submissions';
import { base64BodyLimitBytes, isFirestoreAutoId, readJsonBodyWithinLimit } from '@/lib/request-guards';
import { MARKETING_ASSET_MAX_BYTES } from '@/lib/vendor-marketing-upload';
import {
  handleMarketingAssetUpload,
  type MarketingAssetHandlerResult,
} from '@/lib/vendor-marketing-upload-handler';
import {
  createInMemoryMarketingAssetRateLimitStore,
  decideMarketingAssetRateLimit,
} from '@/lib/vendor-marketing-upload-rate-limit';

/** Mirrors the handler's own fallback -- decideMarketingAssetRateLimit() always returns a
 *  non-null retryAfterMs when allowed is false, so this branch is defensive, not load-bearing. */
const MARKETING_ASSET_ROUTE_DEFAULT_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

const MAX_BODY_BYTES = base64BodyLimitBytes(MARKETING_ASSET_MAX_BYTES);

/**
 * POST /api/vendors/[id]/marketing-asset -- PUBLIC, unauthenticated route (mission
 * vendor-gated-registration-flow, M2 F18). A vendor who has already submitted the full
 * registration form (F14) uploads their logo or one of 3 product photos against their own
 * submission id, mirroring F7's proof-of-payment route exactly (non-enumerable existence,
 * rate-limit-shields-everything, overwrite semantics). Deliberately NOT capability-gated --
 * same public-submitter posture as F7.
 *
 * Thin wrapper only -- every load-bearing property is proven against the pure
 * lib/vendor-marketing-upload-handler.ts directly, never against this file. See
 * app/api/vendors/[id]/proof-of-payment/route.ts (F7) for the pattern this mirrors.
 */

const rateLimitStore = createInMemoryMarketingAssetRateLimitStore();

/** Mirrors app/api/vendors/[id]/proof-of-payment/route.ts's deriveRateLimitKey() exactly. */
function deriveRateLimitKey(request: NextRequest): string {
  const ip = rateLimitKeyFromHeaders(request.headers);
  return `vendor-marketing-ip:${ip ?? 'unknown'}`;
}

function toResponse(result: MarketingAssetHandlerResult): NextResponse {
  const response = NextResponse.json(result.body, { status: result.status });
  if (result.status === 429 && 'retryAfterMs' in result.body) {
    response.headers.set('Retry-After', String(Math.ceil(result.body.retryAfterMs / 1000)));
  }
  return response;
}

interface MarketingAssetRequestBody {
  assetSlot?: unknown;
  fileName?: unknown;
  mimeType?: unknown;
  sizeBytes?: unknown;
  fileBase64?: unknown;
  resumeToken?: unknown;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;

  // Codex GPT-5.5 finding, 2026-09-01: `request.json()` below parses the entire request body
  // into memory BEFORE any rate-limit check ran, so the "rate-limit-shields-everything"
  // guarantee A34 proves against the pure handler never held at the real HTTP boundary -- a
  // blocked-by-rate-limit caller still paid the parsing cost on every request. The decision
  // (and its attempt record) now happens here, first, against the same rate-limit store the
  // handler itself would use, so a rate-limited caller's body is never even read. The response
  // shape below is byte-identical to what handleMarketingAssetUpload() itself returns for a
  // 429. Once decided here, the handler is called with a no-op rate-limit dependency pair
  // (getPriorAttempts always empty, recordAttempt a no-op) so the real store is never
  // double-recorded for the same request.
  const rateLimitKey = deriveRateLimitKey(request);
  const now = new Date();
  const rateLimitDecision = decideMarketingAssetRateLimit(
    rateLimitKey,
    now,
    rateLimitStore.getPriorAttempts(rateLimitKey),
  );
  rateLimitStore.recordAttempt(rateLimitKey, now);

  if (!rateLimitDecision.allowed) {
    return toResponse({
      status: 429,
      body: {
        error: 'Too many marketing asset upload attempts. Please try again later.',
        retryAfterMs: rateLimitDecision.retryAfterMs ?? MARKETING_ASSET_ROUTE_DEFAULT_RETRY_AFTER_MS,
      },
    });
  }

  // A base64 file is ~4/3 of its decoded size, so the body cap is derived from the file cap. The
  // body is counted as it streams in, whatever Content-Length claims.
  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok && parsed.reason === 'too-large') {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  if (!parsed.ok || parsed.value === null) {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }
  // Untrusted JSON, never null here. Property reads on any other JSON value are safe (they
  // give undefined) and each field is typeof-checked below, as with request.json() before.
  const body = parsed.value as MarketingAssetRequestBody;

  if (!getStorageBucketName()) {
    console.error(
      '[vendors/[id]/marketing-asset/route] Storage bucket not configured; upload refused. ' +
        'Set NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET.',
    );
    return NextResponse.json({ error: 'File upload is temporarily unavailable.' }, { status: 500 });
  }

  const secret = getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET');
  if (!secret) {
    console.error('[vendors/[id]/marketing-asset/route] VENDOR_STAND_PAYMENT_TOKEN_SECRET is unset; refusing all uploads.');
  }

  // Firestore is only opened lazily, after the token gate, so a refused caller never reaches it.
  const getDb = () => getFirestore(initAdmin());

  // Submission ids are Firestore auto-ids: any other shape cannot exist, so skip the read
  // (the handler's response is identical whether or not the submission exists). A submission
  // the committee has decided on is treated like a missing one. Used both for the existence
  // check and again right before the Storage save.
  const readVisibleSubmission = async (submissionId: string) => {
    if (!isFirestoreAutoId(submissionId)) return null;
    const snapshot = await getDb().collection(VENDOR_SUBMISSIONS_COLLECTION).doc(submissionId).get();
    if (!snapshot.exists || !formRecordVisibleToRequest(request, snapshot.data())) return null;
    return snapshot.data() ?? {};
  };

  // The vendor's photo link must be presented for THIS submission id, checked before any read.
  const access = await authoriseVendorUpload(
    { token: body.resumeToken, pathId: id, secret, now },
    { loadSubmission: readVisibleSubmission },
  );
  if (!access.ok) return NextResponse.json(access.body, { status: access.status });

  const uploadable = async (submissionId: string): Promise<boolean> => {
    const data = await readVisibleSubmission(submissionId);
    return data !== null && !isUploadLockedStatus(data.status);
  };
  const result = await handleMarketingAssetUpload(
    {
      submissionId: id,
      assetSlot: typeof body.assetSlot === 'string' ? body.assetSlot : '',
      fileName: typeof body.fileName === 'string' ? body.fileName : '',
      mimeType: typeof body.mimeType === 'string' ? body.mimeType : '',
      sizeBytes: typeof body.sizeBytes === 'number' ? body.sizeBytes : -1,
      fileBase64: typeof body.fileBase64 === 'string' ? body.fileBase64 : '',
    },
    {
      now,
      rateLimitKey,
      getPriorAttempts: () => [],
      recordAttempt: () => {},
      submissionExists: uploadable,
      stillUploadable: uploadable,
      uploadFile: async (plan, fileBase64, mimeType) => {
        const bucket = getStorage(initAdmin()).bucket();
        const file = bucket.file(plan.storagePath);
        await file.save(Buffer.from(fileBase64, 'base64'), { contentType: mimeType });
      },
      updateSubmission: async (submissionId, patch) => {
        await getDb().collection(VENDOR_SUBMISSIONS_COLLECTION).doc(submissionId).update(patch);
      },
    },
  );

  return toResponse(result);
}
