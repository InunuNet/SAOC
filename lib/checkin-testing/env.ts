/**
 * Which deployment a door request belongs to. The host table lives in lib/deploy-env.ts, the one
 * environment model of the app: Host and X-Forwarded-Host must agree, and a host outside the
 * table is `unknown`. This module only names the door's two views of that result.
 */

import { checkinEnvFor, hostContext, type DeployEnv as AppDeployEnv } from '@/lib/deploy-env';
import { isHostedRuntime } from '@/lib/fixture-route-guard';

/** An environment a switch can be stored for. */
export type DeployEnv = Exclude<AppDeployEnv, 'unknown'>;

/** What a request resolves to: a stored-switch environment, or `unknown` (switch OFF, not writable). */
export type RequestEnv = AppDeployEnv;

/** `host` is a forwarded-host value, as the golden vectors pass it (spec T2). */
export function deployEnvForHost(host: string | null | undefined): RequestEnv {
  const { env } = hostContext({ host: null, forwardedHost: host ?? null, hostedRuntime: isHostedRuntime() });
  return checkinEnvFor(env);
}

/** Narrows a request environment to one a switch document can exist for. */
export function isStoredEnv(env: RequestEnv): env is DeployEnv {
  return env !== 'unknown';
}
