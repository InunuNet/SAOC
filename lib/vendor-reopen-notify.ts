// After an admin reopens a vendor's form, the new code has already replaced the old one. This
// works out the admin-only answer: the vendor is emailed when there is an address, and the new
// code and link always come back to the admin, so a failed or skipped email never leaves the
// vendor without a working code (same as the reissue route, which returns its code too).
// Pure and injectable; the code is never logged.

/** Shown to the admin when the email to the vendor was not sent. */
export const REOPEN_EMAIL_FAILED_MESSAGE =
  'The form was reopened, but the email to the vendor could not be sent. Please give the vendor the new code and link below yourself.';

/** Shown to the admin when the application has no email address to send to. */
export const REOPEN_NO_EMAIL_MESSAGE =
  'The form was reopened, but this vendor has no email address on their application, so no email was sent. Please give the vendor the new code and link below yourself.';

export interface ReopenNotifyResponse {
  success: true;
  emailSent: boolean;
  /** The new registration code, for the admin to pass on by hand if needed. Admin-only. */
  registrationCodeId: string;
  registrationLink: string;
  emailError?: string;
}

export interface ReopenNotifyInput {
  /** The application's stored email, as read in the reopen transaction. */
  contactEmail: unknown;
  registrationCodeId: string;
  registrationLink: string;
  /** Sends the reopened-form email to this address. */
  send(contactEmail: string): Promise<void>;
  /** Told about a failed send; must not log the code or the address. */
  onSendError(error: unknown): void;
}

export async function notifyVendorOfReopen(input: ReopenNotifyInput): Promise<ReopenNotifyResponse> {
  const base = {
    success: true as const,
    registrationCodeId: input.registrationCodeId,
    registrationLink: input.registrationLink,
  };
  const contactEmail = typeof input.contactEmail === 'string' ? input.contactEmail.trim() : '';
  if (contactEmail === '') {
    return { ...base, emailSent: false, emailError: REOPEN_NO_EMAIL_MESSAGE };
  }
  try {
    await input.send(contactEmail);
  } catch (error) {
    input.onSendError(error);
    return { ...base, emailSent: false, emailError: REOPEN_EMAIL_FAILED_MESSAGE };
  }
  return { ...base, emailSent: true };
}
