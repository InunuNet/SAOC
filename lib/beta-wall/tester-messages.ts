/**
 * Plain wording for the beta sign-in page. The page reuses the admin login's error messages,
 * some of which talk about "Firebase Auth settings" or an "admin account". A tester must never
 * see that. This is applied on the beta page only; /admin/login keeps its own wording.
 */

export const TESTER_UNAVAILABLE =
  "Sign-in isn't working on this test site right now. Please try again later.";
export const TESTER_RESET_SENT = 'If that address can sign in, a reset link is on its way.';

const ADMIN_WORDING = /firebase|admin|allowlist|allow-list|session|\b401\b|authoris|project/i;

/** Any message that carries admin or technical wording is replaced; plain ones pass unchanged. */
export function testerMessage(message: string): string {
  if (message === '') return message;
  return ADMIN_WORDING.test(message) ? TESTER_UNAVAILABLE : message;
}

/** The reset confirmation for testers, which must not mention an admin account. */
export function testerResetMessage(status: 'prompt' | 'sent', message: string): string {
  return status === 'sent' ? TESTER_RESET_SENT : testerMessage(message);
}
