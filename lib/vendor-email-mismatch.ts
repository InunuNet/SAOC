/**
 * Pure helpers for the vendor registration email check (security PR 2, M2). When the email typed
 * at full registration differs from the one on the approved application, the application's own
 * address is told, partly masked. The registration itself is never held or changed.
 */

/** True when both are non-empty and differ after trimming and lowercasing. Either side missing
 *  or blank means there is nothing to compare, so it is not a mismatch. */
export function emailsDiffer(applicationEmail: unknown, registrationEmail: unknown): boolean {
  if (typeof applicationEmail !== 'string' || typeof registrationEmail !== 'string') return false;
  const a = applicationEmail.trim().toLowerCase();
  const b = registrationEmail.trim().toLowerCase();
  return a !== '' && b !== '' && a !== b;
}

const MASK = '***';

/** `jane@gmail.com` becomes `j***@gmail.com`: first character of the name, then asterisks, then
 *  the whole domain. A value with no usable `@` is fully masked. */
export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at < 1 || at === trimmed.length - 1) return MASK;
  const first = Array.from(trimmed.slice(0, at))[0] ?? '';
  return `${first}${MASK}${trimmed.slice(at)}`;
}
