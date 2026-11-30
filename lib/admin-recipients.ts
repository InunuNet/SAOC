/**
 * The ONE place that decides who receives an admin-facing notification email (new vendor
 * application, contact form, event submission, ticket sale, vendor payment, reconciliation
 * alert, ...). Every admin notice sender resolves its recipients through
 * `resolveAdminNoticeRecipients()`; none may hardcode an address or read an env var itself.
 *
 * Brad (project owner, 30 Nov 2026): every admin email, whatever it is for, goes to both
 * brad@inunu.net and info@saoc.co.za. Before this, notices went only to the
 * ADMIN_EMAIL_ALLOWLIST secret (the /admin login list), which did not include the Secretary's
 * inbox, so she never received the "new vendor application" email.
 *
 * Resolution: the two required addresses, plus every address in ADMIN_EMAIL_ALLOWLIST (so the
 * env/secret override keeps working and an extra admin still gets the notices), deduplicated.
 * The required two can never be dropped by an empty or edited secret.
 *
 * This is a notification list only. It has zero authorization meaning and is never consulted
 * by the /admin login boundary.
 */
import { getVendorAdminNotifyRecipients } from './vendor-admin-notify-recipients';

export const REQUIRED_ADMIN_NOTICE_RECIPIENTS: readonly string[] = [
  'brad@inunu.net',
  'info@saoc.co.za',
];

export function resolveAdminNoticeRecipients(extra: readonly string[] = []): string[] {
  const merged = [
    ...REQUIRED_ADMIN_NOTICE_RECIPIENTS,
    ...getVendorAdminNotifyRecipients(),
    ...extra.map((entry) => entry.trim().toLowerCase()).filter((entry) => entry.length > 0),
  ];
  return [...new Set(merged)];
}
