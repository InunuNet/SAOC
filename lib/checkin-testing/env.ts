/**
 * Which deployment a request belongs to, read from its host. Beta and live share one Firebase
 * project, so the host is the only thing that tells them apart (offline-door-checkin spec T2).
 * Pure: no environment variable, no I/O. Anything not named here is live, the stricter side.
 */

export type DeployEnv = 'beta' | 'live' | 'local';

const BETA_HOST = 'beta.saoc.co.za';
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', 'dev.saoc.co.za']);
const PORT_SUFFIX = /:\d{1,5}$/;
const TRAILING_DOT = /\.$/;

/**
 * `host` is the `x-forwarded-host` value, else the `host` header (the same order as
 * lib/admin-request-guard.ts). Only the first comma entry counts; case, port and a trailing dot
 * are ignored. Exactly `beta.saoc.co.za` is beta; `localhost`, `127.0.0.1` and `dev.saoc.co.za`
 * are local; every other host, including a missing one, is live.
 */
export function deployEnvForHost(host: string | null | undefined): DeployEnv {
  if (typeof host !== 'string') return 'live';
  const first = host.split(',')[0] ?? '';
  const normalised = first.trim().toLowerCase().replace(PORT_SUFFIX, '').replace(TRAILING_DOT, '');
  if (normalised === BETA_HOST) return 'beta';
  if (LOCAL_HOSTS.has(normalised)) return 'local';
  return 'live';
}
