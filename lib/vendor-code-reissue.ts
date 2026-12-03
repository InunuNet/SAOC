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
