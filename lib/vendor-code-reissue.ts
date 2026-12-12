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
