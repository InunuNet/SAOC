/**
 * Pure logic behind /admin/login's error copy and password reset. No firebase import, so
 * it can be unit-tested directly. The page owns every Firebase call; this module only
 * decides what the admin is told. Raw Firebase text (`err.message`) never leaves here.
 */

export const GENERIC_SIGN_IN_ERROR = 'Sign-in failed. Please try again.';
export const NETWORK_ERROR_MESSAGE = 'Network error — check your connection and try again.';

const INVALID_CREDENTIAL_MESSAGE = 'Email or password not recognised.';
const TOO_MANY_REQUESTS_MESSAGE = 'Too many attempts. Please wait a few minutes and try again.';
const RESET_RESPONSE_MESSAGE = 'If that address has an admin account, a reset link is on its way.';
const RESET_EMPTY_PROMPT_MESSAGE = 'Enter your email address first, then choose Forgot password.';

// Every code that means "these credentials did not work" maps to one string, so the
// response never reveals whether the email has an account.
const INVALID_CREDENTIAL_CODES: ReadonlySet<string> = new Set([
  'auth/invalid-credential',
  'auth/invalid-login-credentials',
  'auth/wrong-password',
  'auth/user-not-found',
  'auth/invalid-email',
  'auth/missing-password',
]);

export type PasswordResetResult = { status: 'prompt' | 'sent'; message: string };

export function firebaseErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code: unknown }).code)
    : undefined;
}

export function passwordSignInErrorMessage(err: unknown): string {
  const code = firebaseErrorCode(err);
  if (code !== undefined && INVALID_CREDENTIAL_CODES.has(code)) {
    return INVALID_CREDENTIAL_MESSAGE;
  }
  switch (code) {
    case 'auth/too-many-requests':
      return TOO_MANY_REQUESTS_MESSAGE;
    case 'auth/network-request-failed':
      return NETWORK_ERROR_MESSAGE;
    default:
      return GENERIC_SIGN_IN_ERROR;
  }
}

export function federatedSignInErrorMessage(err: unknown): string {
  switch (firebaseErrorCode(err)) {
    case 'auth/popup-closed-by-user':
      return 'Sign-in was cancelled before it completed. Please try again.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the sign-in popup. Please allow popups for this site and try again.';
    case 'auth/admin-restricted-operation':
      return 'This sign-in method is restricted for this account. Contact an administrator.';
    case 'auth/unauthorized-domain':
      return "This site's domain is not authorised in Firebase Auth settings. An administrator must add it.";
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists for this email with a different sign-in method.';
    case 'auth/operation-not-allowed':
      return 'This sign-in method is not enabled for this project. Contact an administrator.';
    case 'auth/network-request-failed':
      return NETWORK_ERROR_MESSAGE;
    case 'auth/cancelled-popup-request':
      return 'Another sign-in attempt is already in progress.';
    default:
      return GENERIC_SIGN_IN_ERROR;
  }
}

/**
 * Sends a reset email through the injected `send` and answers identically whether it
 * resolves or rejects, so the response cannot be used to probe which emails are admins.
 * Only the error code is logged — never the email or the error message.
 */
export async function requestPasswordReset(
  email: string,
  send: (email: string) => Promise<void>,
): Promise<PasswordResetResult> {
  const trimmed = email.trim();
  if (trimmed === '') {
    return { status: 'prompt', message: RESET_EMPTY_PROMPT_MESSAGE };
  }

  try {
    await send(trimmed);
  } catch (err: unknown) {
    console.error('Password reset request failed', { code: firebaseErrorCode(err) });
  }
  return { status: 'sent', message: RESET_RESPONSE_MESSAGE };
}
