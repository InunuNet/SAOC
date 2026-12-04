/**
 * The single place a door-staff gate learns whether check-in testing is on. The environment comes
 * from the request host only (never a body field, cookie, token or any other header), and the
 * answer comes from the resolver. Outside a request, or on any error, the answer is false.
 */

import { headers } from 'next/headers';

import { ROLE_TO_CAPABILITIES, type Capability } from '@/lib/admin-roles';
import { deployEnvForHost, type DeployEnv } from '@/lib/checkin-testing/env';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { isCheckinTestingOn } from '@/lib/checkin-testing/switch';

/** `x-forwarded-host` first, then `host`: the order lib/admin-request-guard.ts uses. */
export function deployEnvForHeaders(source: { get(name: string): string | null }): DeployEnv {
  return deployEnvForHost(source.get('x-forwarded-host') ?? source.get('host'));
}

/** The environment of the request being served now; live when it cannot be read. */
export async function currentDeployEnv(): Promise<DeployEnv> {
  try {
    return deployEnvForHeaders(await headers());
  } catch (error) {
    console.warn('[checkin-testing] No request headers, treating the host as live:', {
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return 'live';
  }
}

/**
 * The `checkinTestingOn` input for `hasCapability` for the request being served now. Only a
 * capability door staff hold can be opened by the switch, so any other capability skips the read.
 */
export async function checkinTestingOnForCapability(
  capability: Capability,
  now: Date,
): Promise<boolean> {
  if (!ROLE_TO_CAPABILITIES['door-staff'].has(capability)) return false;
  return checkinTestingOnForRequest(now);
}

/** The resolver answer for the request being served now, whatever the capability. */
export async function checkinTestingOnForRequest(now: Date): Promise<boolean> {
  try {
    const env = await currentDeployEnv();
    return isCheckinTestingOn(await getCheckinTestingState(env, now), now);
  } catch (error) {
    console.error('[checkin-testing] Could not resolve the switch, treating testing as off:', {
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}
