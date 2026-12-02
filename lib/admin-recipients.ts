/**
 * The ONE place that decides who receives an admin-facing notification email (new vendor
 * application, contact form, event submission, ticket sale, vendor payment, reconciliation
 * alert, ...). Every admin notice sender resolves its recipients through
 * `resolveAdminNoticeRecipients(site)`; none may hardcode an address or read an env var itself.
 *
 * Brad (project owner, 30 Nov 2026): brad@inunu.net gets EVERY admin email. Lee-Ann gets the
 * ones for the site she runs: 2027national@gmail.com for the National Orchid Show (NOS) and
 * info@saoc.co.za for the SAOC site.
 *
 * Resolution: the site's required addresses, plus every address in ADMIN_EMAIL_ALLOWLIST (so
 * the env/secret override keeps working and an extra admin still gets the notices), deduplicated.
 * The OTHER site's Lee-Ann address is removed from those extras, because the allowlist is also the
 * /admin login list and may hold her login for either site. The required addresses can never be
 * dropped by an empty or edited secret. A notice whose site cannot be told apart (`'both'`) goes to every required address of both sites.
 *
 * This is a notification list only. It has zero authorization meaning and is never consulted
 * by the /admin login boundary.
 */
import { isHostedRuntime } from './fixture-route-guard';
import { getVendorAdminNotifyRecipients } from './vendor-admin-notify-recipients';
import type { Site } from './site-hosts';

export type AdminNoticeSite = Site | 'both';

const BRAD_ADMIN_ADDRESS = 'brad@inunu.net';

export const REQUIRED_ADMIN_NOTICE_RECIPIENTS_BY_SITE: Readonly<Record<Site, readonly string[]>> = {
  nos: [BRAD_ADMIN_ADDRESS, '2027national@gmail.com'],
  saoc: [BRAD_ADMIN_ADDRESS, 'info@saoc.co.za'],
};

export const ALL_REQUIRED_ADMIN_NOTICE_RECIPIENTS: readonly string[] = [
  ...new Set([
    ...REQUIRED_ADMIN_NOTICE_RECIPIENTS_BY_SITE.nos,
    ...REQUIRED_ADMIN_NOTICE_RECIPIENTS_BY_SITE.saoc,
  ]),
];

const SIMPLE_EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** Required addresses for a site; an unrecognised value fails safe to both sites. */
export function requiredAdminNoticeRecipients(site: AdminNoticeSite): readonly string[] {
  if (site === 'nos' || site === 'saoc') return REQUIRED_ADMIN_NOTICE_RECIPIENTS_BY_SITE[site];
  return ALL_REQUIRED_ADMIN_NOTICE_RECIPIENTS;
}

/** The other site's Lee-Ann address, which an env extra must never smuggle into this site's mail. */
function otherSiteAddresses(site: AdminNoticeSite): readonly string[] {
  if (site !== 'nos' && site !== 'saoc') return [];
  const own = REQUIRED_ADMIN_NOTICE_RECIPIENTS_BY_SITE[site];
  const other = REQUIRED_ADMIN_NOTICE_RECIPIENTS_BY_SITE[site === 'nos' ? 'saoc' : 'nos'];
  return other.filter((address) => !own.includes(address));
}

/**
 * Local E2E safety net: off the hosted runtime (K_SERVICE unset), `ADMIN_NOTICE_TEST_REDIRECT`
 * replaces the whole recipient list (required and allowlist addresses included) so a test run
 * never mails a real person. On the hosted runtime the variable is ignored entirely.
 */
function testRedirectRecipient(): string | null {
  if (isHostedRuntime()) return null;
  const candidate = process.env['ADMIN_NOTICE_TEST_REDIRECT']?.trim().toLowerCase() ?? '';
  if (SIMPLE_EMAIL.test(candidate)) return candidate;
  warnRedirectUnsetOnce();
  return null;
}

let warnedRedirectUnset = false;

/** One loud warning per process (first resolution) when a local server mails real admins. */
function warnRedirectUnsetOnce(): void {
  if (warnedRedirectUnset || typeof console === 'undefined') return;
  warnedRedirectUnset = true;
  console.warn(
    '[admin-recipients] WARNING: ADMIN_NOTICE_TEST_REDIRECT is unset or invalid on a non-hosted ' +
      'runtime. Admin notices will go to the REAL admin recipients.',
  );
}

/** True only off the hosted runtime with a valid redirect address set. Never exposes the address. */
export function isAdminNoticeRedirectActive(): boolean {
  if (isHostedRuntime()) return false;
  return SIMPLE_EMAIL.test(process.env['ADMIN_NOTICE_TEST_REDIRECT']?.trim().toLowerCase() ?? '');
}

export function resolveAdminNoticeRecipients(
  site: AdminNoticeSite,
  extra: readonly string[] = [],
): string[] {
  const redirect = testRedirectRecipient();
  if (redirect) return [redirect];
  const excluded = otherSiteAddresses(site);
  const optional = [...getVendorAdminNotifyRecipients(), ...extra.map((entry) => entry.trim().toLowerCase())]
    .filter((entry) => !excluded.includes(entry));
  const merged = [...requiredAdminNoticeRecipients(site), ...optional].filter((entry) =>
    SIMPLE_EMAIL.test(entry),
  );
  return [...new Set(merged)];
}

/**
 * Sends one email per recipient without letting one bad or rate-limited address fail the rest.
 * Rejects (with the first error) only when a REQUIRED address (of either site) was not accepted; a failure for
 * an extra allowlist address is ignored.
 */
export async function sendToAllRecipients(
  recipients: readonly string[],
  send: (to: string) => Promise<void>,
): Promise<void> {
  const results = await Promise.allSettled(recipients.map((to) => send(to)));
  results.forEach((result, index) => {
    if (result.status === 'rejected' && ALL_REQUIRED_ADMIN_NOTICE_RECIPIENTS.includes(recipients[index])) {
      throw result.reason;
    }
  });
}
