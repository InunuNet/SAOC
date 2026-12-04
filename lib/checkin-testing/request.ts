/**
 * The single place a door-staff gate learns whether check-in testing is on. The environment comes
 * from the request host only (never a body field, cookie, token or any other header), and the
 * answer comes from the resolver. Outside a request, or on any error, the answer is false.
 */

import { headers } from 'next/headers';

import { ROLE_TO_CAPABILITIES, type Capability } from '@/lib/admin-roles';
import { isStoredEnv, type RequestEnv } from '@/lib/checkin-testing/env';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { isCheckinTestingOn } from '@/lib/checkin-testing/switch';
import { checkinEnvFor } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';

/** Both headers go to the shared environment model, which needs them to agree. */
export function deployEnvForHeaders(source: { get(name: string): string | null }): RequestEnv {
  return checkinEnvFor(hostContextOfHeaders(source).env);
}

/** The environment of the request being served now; unknown when it cannot be read. */
export async function currentDeployEnv(): Promise<RequestEnv> {
  try {
    return deployEnvForHeaders(await headers());
  } catch (error) {
    console.warn('[checkin-testing] No request headers, treating the host as unknown:', {
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return 'unknown';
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
    if (!isStoredEnv(env)) return false; // an unknown host reads OFF
    return isCheckinTestingOn(await getCheckinTestingState(env, now), now);
  } catch (error) {
    console.error('[checkin-testing] Could not resolve the switch, treating testing as off:', {
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}
