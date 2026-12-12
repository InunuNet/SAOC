// Who may pass the beta wall: admins (the exact /admin rule) plus verified emails on
// BETA_TESTER_ALLOWLIST, a comma list in the SAOC_APP_SECRETS bundle. Empty by default.

import type { DecodedIdToken } from 'firebase-admin/auth';

import { isAdminToken } from '@/lib/admin-auth';
import { getSecret } from '@/lib/secrets';

const TESTER_ALLOWLIST_KEY = 'BETA_TESTER_ALLOWLIST';

function testerAllowlist(): string[] {
  return (getSecret(TESTER_ALLOWLIST_KEY) ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
}

export function isBetaPassEligible(decoded: DecodedIdToken): boolean {
  if (isAdminToken(decoded)) return true;
  if (decoded.email_verified !== true) return false;
  if (typeof decoded.email !== 'string' || decoded.email.trim() === '') return false;
  return testerAllowlist().includes(decoded.email.trim().toLowerCase());
}
