import { CheckinTestingPanel } from '@/components/admin/CheckinTestingPanel';
import { DoorTestTicketsPanel, type DoorTestTicketTypeChoice } from '@/components/admin/DoorTestTicketsPanel';
import { PageHeader, PageShell } from '@/components/admin/PageHeader';
import { SettingsProfile } from '@/components/admin/SettingsProfile';
import { SettingsSignOut } from '@/components/admin/SettingsSignOut';
import { requireAdminPage, strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { loadActiveTestTicketTypes } from '@/lib/checkin-testing/active-types';
import { isStoredEnv } from '@/lib/checkin-testing/env';
import { currentDeployEnv } from '@/lib/checkin-testing/request';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { isCheckinTestingOn } from '@/lib/checkin-testing/switch';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Settings' };

const PROVIDER_LABELS: Record<string, string> = {
  password: 'Email and password',
  'google.com': 'Google',
  'microsoft.com': 'Microsoft',
  'apple.com': 'Apple',
};
const ALL_SHOWS_SCOPE = '*';
const NO_ROLES = 'No roles assigned';

/** One line per scope in a `roles` claim shaped Record<string, string[]>; anything else is no roles. */
function roleLinesFromClaim(roles: unknown): string[] {
  if (typeof roles !== 'object' || roles === null || Array.isArray(roles)) return [NO_ROLES];
  const lines: string[] = [];
  for (const [scope, names] of Object.entries(roles)) {
    if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) return [NO_ROLES];
    const scopeLabel = scope === ALL_SHOWS_SCOPE ? 'All shows' : scope;
    lines.push(`${scopeLabel}: ${names.join(', ')}`);
  }
  return lines.length > 0 ? lines : [NO_ROLES];
}

/**
 * /admin/settings -- general Settings, open to every signed-in admin (mission
 * payment-gateway-settings F2). Read-only profile from the verified session token, never from the
 * client. Payment settings live at /admin/payments behind their own owner-only gate.
 */
export default async function AdminSettingsPage() {
  const session = await requireAdminPage();

  const token = session.decodedToken;
  const provider = token.firebase?.sign_in_provider;
  const name = typeof token.name === 'string' && token.name !== '' ? token.name : null;

  // Owner only (capability manage-checkin-testing, strict); the route enforces it again.
  const canManageCheckinTesting = await strictCapabilityAllowed(token, 'manage-checkin-testing');
  let testingOn = false;
  let testingEndsAt: string | null = null;
  let testTicketTypes: DoorTestTicketTypeChoice[] = [];
  const testingEnv = canManageCheckinTesting ? await currentDeployEnv() : 'unknown';
  if (isStoredEnv(testingEnv)) {
    const now = new Date();
    const state = await getCheckinTestingState(testingEnv, now, undefined, { fresh: true });
    testingOn = isCheckinTestingOn(state, now);
    testingEndsAt = testingOn && state ? state.endsAt.toISOString() : null;
    try {
      const types = await loadActiveTestTicketTypes();
      testTicketTypes = [...types].map(([slug, info]) => ({
        slug,
        name: info.title,
        requiresDaySelection: info.requiresDaySelection,
      }));
    } catch (error) {
      console.error('[admin/settings] ticket types unavailable:', {
        operation: 'load active ticket types',
        exceptionType: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  return (
    <PageShell>
      <PageHeader title="Settings" />
      <div className="flex max-w-[520px] flex-col gap-4">
        {canManageCheckinTesting ? (
          <CheckinTestingPanel initialOn={testingOn} initialEndsAt={testingEndsAt} />
        ) : null}
        {canManageCheckinTesting && testingOn && testTicketTypes.length > 0 ? (
          <DoorTestTicketsPanel ticketTypes={testTicketTypes} />
        ) : null}
        <SettingsProfile
          name={name}
          email={token.email ?? null}
          providerLabel={provider ? (PROVIDER_LABELS[provider] ?? provider) : '—'}
          roleLines={roleLinesFromClaim(token.roles)}
          signOutLabel="Sign out"
          signOutHelp="Signing out ends your session on every device."
          signOutControl={<SettingsSignOut />}
        />
      </div>
    </PageShell>
  );
}
