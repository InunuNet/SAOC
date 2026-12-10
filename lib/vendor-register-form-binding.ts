// Server-only: ties a rendered registration form to the application of the session it was
// rendered for. The register page puts the value in the form; the form sends it back
// as `formFor`; POST /api/vendors/register recomputes it from the session cookie and refuses a
// mismatch before anything is claimed or written. Without it, a tab still holding vendor A's form
// would be saved under vendor B once B's link replaced the session cookie in another tab.
// The code generation is deliberately NOT part of it: a vendor whose session expired and whose
// code was reissued re-enters in the same tab, and the form they already hold must still be
// theirs. A revoked generation is refused separately, by claimRegistrationToken's
// expectedGeneration.
// HMAC over the verified ids with the registration token secret, so it cannot be forged and
// reveals nothing about the application.
import { createHmac, timingSafeEqual } from 'node:crypto';

const FORM_BINDING_SEED = 'saoc-vendor-register-form-for';

/** The body field the form echoes the binding in. */
export const VENDOR_REGISTER_FORM_BINDING_FIELD = 'formFor';

/** The error the register route answers with on a mismatch (HTTP 409). */
export const FORM_SESSION_MISMATCH_ERROR = 'form-session-mismatch';

export function vendorRegisterFormBinding(
  secret: string,
  applicationId: string,
): string {
  return createHmac('sha256', secret)
    .update(`${FORM_BINDING_SEED}:${applicationId}`)
    .digest('hex');
}

/** True only when `supplied` is exactly the binding for this application. */
export function isVendorRegisterFormBindingValid(
  secret: string,
  applicationId: string,
  supplied: unknown,
): boolean {
  if (typeof supplied !== 'string' || supplied === '') return false;
  const expected = Buffer.from(vendorRegisterFormBinding(secret, applicationId));
  const given = Buffer.from(supplied);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
