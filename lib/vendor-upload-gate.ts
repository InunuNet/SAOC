import { photoLinkIsCurrent } from './vendor-photo-link-generation.ts';
import { mintVendorPhotoResumeToken, verifyVendorPhotoResumeToken } from './vendor-photo-resume-token.ts';
import { isUploadLockedStatus } from './vendor-upload-lock.ts';

// vendor-upload-hardening ADR-2: main's gate plus the generation check (revoked link = same 403) and
// `generation` on the ok result (the route's commit transaction re-checks it).

/**
 * REFERENCE GOLDEN for lib/vendor-upload-gate.ts (vendor-upload-token-gate). The dev may restructure
 * internals; every exported name, signature and the behaviour pinned by goldens/upload-gate-vectors.json
 * must hold.
 *
 * The one credential for every public vendor upload (logo, product photos, proof of payment): the
 * photo-resume token (lib/vendor-photo-resume-token.ts), bound to the URL's submission id. The same
 * token the photo page already receives in its ?token= link; the register route hands a fresh one to
 * the post-register success screen. Pure: relative imports only, no Firebase, the clock and the
 * submission loader are injected.
 */

/** Existing wording: the photo page's own invalid-link sentence (app/(nos)/national-show/vendors/photos/page.tsx). */
export const VENDOR_UPLOAD_REFUSED_ERROR =
  'This photo upload link is no longer valid. Please contact SAOC if you believe this is an error.';

/** Existing wording: the upload endpoint's decided-submission refusal (bef9927dc). */
export const VENDOR_UPLOAD_LOCKED_ERROR = 'This submission is no longer accepting uploads.';

export type VendorUploadAccess =
  | { ok: true; generation: number }
  | { ok: false; status: 403 | 409; body: { error: string } };

export interface AuthoriseVendorUploadInput {
  /** The request body's resumeToken, untrusted and untyped. */
  token: unknown;
  /** The [id] route segment. */
  pathId: string;
  /** getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET'); unset refuses everyone. */
  secret: string | undefined;
  now: Date;
}

export interface AuthoriseVendorUploadDeps {
  /** Read only for a token already proven to belong to pathId; null when missing or not visible to this host. */
  loadSubmission(id: string): Promise<{ status?: unknown; approvalSource?: unknown; photoLinkGeneration?: unknown } | null>;
}

function refused(): VendorUploadAccess {
  return { ok: false, status: 403, body: { error: VENDOR_UPLOAD_REFUSED_ERROR } };
}

/**
 * Every token failure (absent, not a string, malformed, wrong signature, expired, another vendor's,
 * another token domain's, secret unset) gets the same 403 and never reads the submission, so the
 * answer is identical for every id. Only a caller holding THIS submission's valid link learns that
 * it is decided (409).
 */
export async function authoriseVendorUpload(
  input: AuthoriseVendorUploadInput,
  deps: AuthoriseVendorUploadDeps,
): Promise<VendorUploadAccess> {
  if (typeof input.token !== 'string' || input.token.length === 0 || !input.secret) return refused();

  // Constant-time HMAC compare and expiry live in the verifier; never re-implemented here.
  const verification = verifyVendorPhotoResumeToken({ token: input.token, secret: input.secret, now: input.now });
  if (!verification.ok || verification.vendorSubmissionId !== input.pathId) return refused();

  const submission = await deps.loadSubmission(input.pathId);
  if (!submission) return refused();
  // A link superseded by a resend is refused exactly like any other dead link.
  if (!photoLinkIsCurrent(verification.generation, submission)) return refused();
  if (isUploadLockedStatus(submission.status, submission.approvalSource)) {
    return { ok: false, status: 409, body: { error: VENDOR_UPLOAD_LOCKED_ERROR } };
  }
  return { ok: true, generation: verification.generation };
}

interface RegistrationResult {
  status: number;
  body: unknown;
}

/**
 * Adds a fresh photo-resume token to a successful registration's response so the success screen can
 * upload (the single-use registration session is spent by then). Any other result, or an unset
 * secret, is returned unchanged; never an undefined own-property. Never mutates its input.
 */
export function withRegistrationUploadToken<R extends RegistrationResult>(
  result: R,
  secret: string | undefined,
  now: Date,
): R {
  if (result.status !== 201 || !secret) return result;
  const body = result.body as { id?: unknown };
  if (typeof body !== 'object' || body === null || typeof body.id !== 'string') return result;
  const { token } = mintVendorPhotoResumeToken({ vendorSubmissionId: body.id, secret, now });
  return { ...result, body: { ...(result.body as object), resumeToken: token } };
}
