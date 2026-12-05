// lib/checkin-testing/test-marking.ts
// Door-test tickets are rehearsal artefacts the owner issues to committee members from the admin
// settings page. They must stay unmistakably marked as tests (team-lead ruling, 5 Dec 2026): the
// subject prefix and the notice block inside their mail. The words are exactly the ones door-test
// mail carried on main at 9655c314. The "no test wording" go-live rule is about what the public
// and real buyers see; this module is imported only from lib/checkin-testing/** and the door-test
// mail template parts, never from a public route, page, or the checkout and payment mail builders
// (contracts/checks/door-test-marking/check-import-boundary.mjs enforces that).
import { TEST_MAIL_SUBJECT_PREFIX, withTestSubjectPrefix } from '@/lib/mail-test-marker';

export const DOOR_TEST_NOTICE_HEADLINE = 'Testing only, not live';
export const DOOR_TEST_NOTICE_SUBLINE = 'No real payment is taken';
export const DOOR_TEST_SUBJECT_PREFIX = TEST_MAIL_SUBJECT_PREFIX;

// Idempotent, so sendEmail's own beta marking never doubles it.
export function withDoorTestSubjectPrefix(subject: string): string {
  return withTestSubjectPrefix(subject);
}
