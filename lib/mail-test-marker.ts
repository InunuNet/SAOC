// One rule for marking mail sent from a non-live environment, so a single Gmail filter
// (subject:"Testing only, not live") removes all test mail. Applied at the one send choke point,
// sendEmail in lib/email.ts. Pure: imports only the environment type.
import type { DeployEnv } from '@/lib/deploy-env';

export const TEST_MAIL_SUBJECT_PREFIX = '[Testing only, not live]';

/** Beta and local mail is test mail. Live is never marked; unknown never sends at all. */
export function isTestMailEnv(env: DeployEnv): boolean {
  return env === 'beta' || env === 'local';
}

/** Prefixes a subject exactly once; a subject that already carries the prefix is returned as is. */
export function withTestSubjectPrefix(subject: string): string {
  if (subject.startsWith(TEST_MAIL_SUBJECT_PREFIX)) return subject;
  return `${TEST_MAIL_SUBJECT_PREFIX} ${subject}`;
}

/** The subject to send for a mail belonging to `env`. */
export function subjectForEnv(env: DeployEnv, subject: string): string {
  return isTestMailEnv(env) ? withTestSubjectPrefix(subject) : subject;
}
