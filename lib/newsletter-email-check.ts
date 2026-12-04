// The browser's email check for the newsletter forms. No imports, so client components can use it.
// Same shape the server enforces (normaliseNewsletterEmail): a typo never costs a round trip or one
// of the hourly attempts.

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type NewsletterEmailProblem = 'required' | 'invalid';

export function newsletterEmailProblem(raw: unknown): NewsletterEmailProblem | null {
  if (typeof raw !== 'string' || raw.trim() === '') return 'required';
  return EMAIL_SHAPE.test(raw.trim()) ? null : 'invalid';
}
