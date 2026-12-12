import { formRecordsShareEnv } from './deploy-env';

/**
 * Round 2 BUG 6 -- a vendor who has already completed registration must not be handed a fresh
 * registration code: the new code could only be used to start a second registration.
 * Mirrors the "consumed" test the register page and verify-code route already apply
 * (either the token or the code consumed timestamp counts).
 */
export interface RegistrationConsumedFields {
  registrationTokenConsumedAt?: unknown;
  registrationCodeConsumedAt?: unknown;
}

export const REISSUE_REGISTERED_ERROR =
  'Cannot reissue a code: this vendor has already registered.';

export function isRegistrationConsumed(data: RegistrationConsumedFields): boolean {
  return Boolean(data.registrationTokenConsumedAt) || Boolean(data.registrationCodeConsumedAt);
}

/**
 * True when no NEW registration may be created for this application: it is already registered
 * (either stamp), or an admin has bound a correction window to its stored registration. A
 * session issued for a correction may only ever reach POST /api/vendors/register/edit; the
 * create route and its single-use claim both refuse on this.
 */
export function isRegistrationClosedForCreate(
  data: RegistrationConsumedFields & { editSubmissionId?: unknown },
): boolean {
  if (isRegistrationConsumed(data)) return true;
  return typeof data.editSubmissionId === 'string' && data.editSubmissionId !== '';
}

export const REISSUE_NOT_APPROVED_ERROR = 'Cannot reissue a code: this application is not approved.';

/**
 * The reissue decision, evaluated against the document as the transaction reads it (so a
 * registration claim that commits between an earlier read and the write is seen). Pure: Firestore
 * may run it more than once.
 */
export function decideReissue(
  data: RegistrationConsumedFields & { status?: unknown },
  patch: object,
): { ok: true; patch: object } | { ok: false; error: string } {
  if (data.status !== 'approved') return { ok: false, error: REISSUE_NOT_APPROVED_ERROR };
  if (isRegistrationConsumed(data)) return { ok: false, error: REISSUE_REGISTERED_ERROR };
  return { ok: true, patch };
}

export const REOPEN_NOT_REGISTERED_ERROR =
  'Cannot reopen the form: this vendor has not registered yet. Reissue their registration code instead.';

export const REOPEN_NOT_APPROVED_ERROR = 'Cannot reopen the form: this application is not approved.';

/**
 * The reopen decision (vendor corrections after registering). The mirror image of
 * decideReissue: it needs a vendor who HAS registered, because only then is there a stored
 * registration to correct. Evaluated on the document as the transaction reads it. Pure.
 */
export function decideReopen(
  data: RegistrationConsumedFields & { status?: unknown },
  patch: object,
): { ok: true; patch: object } | { ok: false; error: string } {
  if (data.status !== 'approved') return { ok: false, error: REOPEN_NOT_APPROVED_ERROR };
  if (!isRegistrationConsumed(data)) return { ok: false, error: REOPEN_NOT_REGISTERED_ERROR };
  return { ok: true, patch };
}

/** Whether the admin page offers "Reopen form for corrections": exactly the route's decision. */
export function canReopenForCorrections(
  data: RegistrationConsumedFields & { status?: unknown },
): boolean {
  return decideReopen(data, {}).ok;
}

export const REOPEN_OTHER_SITE_ERROR =
  'Cannot reopen the form: this registration and the application it matched belong to different sites (the live site and the test site). Nothing was changed.';

export const REOPEN_APPLICATION_LINKED_ELSEWHERE_ERROR =
  'Cannot reopen the form: this application is already linked to a different vendor registration. Nothing was changed.';

export const REOPEN_SUBMISSION_LINKED_ELSEWHERE_ERROR =
  'Cannot reopen the form: this registration is linked to a different application. Nothing was changed.';

export interface ReopenLinkInput {
  /** The submission the admin is reopening. */
  submissionId: string;
  /** Its stored applicationId, as the transaction reads it (absent on older submissions). */
  submissionApplicationId: unknown;
  /** The application the reopen will open. */
  applicationId: string;
  /** Ids of every submission already holding this applicationId, as the transaction reads them. */
  linkedSubmissionIds: readonly string[];
  /** The two records' deployEnv stamps, as the transaction reads them. */
  submissionDeployEnv: unknown;
  applicationDeployEnv: unknown;
}

/**
 * The reopen binds the window to exactly one submission. It is refused when the two records belong
 * to different environments (live and beta), when the application is already linked to another
 * submission (the correction could land on the wrong one) or when the
 * submission names another application. `stampApplicationId` is true for an older submission
 * that has no link yet. Pure.
 */
export function decideReopenLink(
  input: ReopenLinkInput,
): { ok: true; stampApplicationId: boolean } | { ok: false; error: string } {
  if (!formRecordsShareEnv(input.submissionDeployEnv, input.applicationDeployEnv)) {
    return { ok: false, error: REOPEN_OTHER_SITE_ERROR };
  }
  const own = input.submissionApplicationId;
  if (typeof own === 'string' && own !== '' && own !== input.applicationId) {
    return { ok: false, error: REOPEN_SUBMISSION_LINKED_ELSEWHERE_ERROR };
  }
  if (input.linkedSubmissionIds.some((id) => id !== input.submissionId)) {
    return { ok: false, error: REOPEN_APPLICATION_LINKED_ELSEWHERE_ERROR };
  }
  return { ok: true, stampApplicationId: own !== input.applicationId };
}
