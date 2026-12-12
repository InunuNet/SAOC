// Environment core for the live and beta split (docs/live-beta-split.md).
//
// Pure functions and constants only. This module imports nothing so it loads in Edge
// middleware, client bundles and Node alike. It holds key NAMES, never key values.
// The one process.env read is originsFor('local'), which uses the two NEXT_PUBLIC_* site URLs
// (read as literal property accesses so Next inlines them into client bundles).

export type DeployEnv = 'live' | 'beta' | 'local' | 'unknown';
export type KnownEnv = 'live' | 'beta' | 'local';
export type SiteId = 'saoc' | 'nos';
export type PaymentMode = 'live' | 'sandbox' | 'off';
export type GatewayMode = 'live' | 'sandbox';
export interface HostContext {
  env: DeployEnv;
  site: SiteId | null;
}
export interface WallPolicy {
  prompt: boolean;
  acceptCredentials: boolean;
  noindex: boolean;
}

export const LIVE_PAYMENTS_FLAG = 'LIVE_PAYMENTS_ENABLED';
export const BETA_DAILY_MAIL_CAP = 30;

const FLAG_ON = 'true';
const LOCAL_PORT = 3002;
const CROSS_SITE_PREFIX = '/go';
const CROSS_SITE_PATTERN = /^\/go\/(saoc|nos)(\/.*)?$/;
const WWW_HOST = 'www.saoc.co.za';
const HTTPS_SCHEME = 'https://';
const APEX_HOST = 'saoc.co.za';

// Origins are built from the host table names so no literal origin sits in lib/ source
// (contract audit-fixes-2026-10-25 A9 forbids hand-edited origins outside lib/site-hosts.ts).
function originOf(host: string): string {
  return `${HTTPS_SCHEME}${host}`;
}

const APEX_ORIGIN = originOf(APEX_HOST);

// The one host table. Exact hostnames only, never a prefix or suffix match.
export const ENV_HOSTS: Readonly<Record<KnownEnv, Readonly<Record<string, SiteId>>>> = {
  live: { 'saoc.co.za': 'saoc', 'www.saoc.co.za': 'saoc', 'nos.saoc.co.za': 'nos' },
  beta: { 'beta.saoc.co.za': 'saoc', 'beta.nos.saoc.co.za': 'nos' },
  local: {
    localhost: 'saoc',
    '127.0.0.1': 'saoc',
    'dev.saoc.co.za': 'saoc',
    'nos.localhost': 'nos',
  },
};

export const ENV_ORIGINS: {
  live: { saoc: string; nos: string };
  beta: { saoc: string; nos: string };
} = {
  live: { saoc: originOf('saoc.co.za'), nos: originOf('nos.saoc.co.za') },
  beta: { saoc: originOf('beta.saoc.co.za'), nos: originOf('beta.nos.saoc.co.za') },
};

const ENV_ORDER: readonly KnownEnv[] = ['live', 'beta', 'local'];

// Cloud Run and App Hosting service names. They abstain from the host vote (see hostContext).
export const PLATFORM_HOST_SUFFIXES = ['.run.app', '.hosted.app'] as const;

// Strict grammar after trim and lower case: dot-joined labels of [a-z0-9-] (1-63 chars, no
// leading or trailing hyphen), at most one trailing dot, at most ':' + 1-5 digits. Anything
// else (userinfo, '/', spaces, empty, empty port, '..', brackets) is malformed: null.
const HOSTNAME_PATTERN =
  /^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)\.?(?::\d{1,5})?$/;

export function normaliseHostname(value: string): string | null {
  const match = HOSTNAME_PATTERN.exec(value.trim().toLowerCase());
  return match ? match[1] : null;
}

export function isPlatformHostname(hostname: string): boolean {
  const host = normaliseHostname(hostname);
  return host !== null && PLATFORM_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

// The hosted runtime (Cloud Run / App Hosting sets K_SERVICE), where the local host names never
// classify, so the beta wall holds on every hosted request. The one exception is a development
// server: `NODE_ENV === 'development'` runs only under `next dev` on a developer's machine, so
// the local names (localhost, 127.0.0.1, nos.localhost, dev.saoc.co.za) classify as the local
// environment there even when K_SERVICE leaks in from a local env file, and that environment has
// no wall prompt. Fail closed: any other NODE_ENV (production, test, unset) with K_SERVICE set
// stays hosted. Next replaces `process.env.NODE_ENV` with a literal at build time, so in a
// production build this reads `'production' !== 'development'` and the dev branch is dead code;
// a deployed server can never take it. A host outside the local table (beta.saoc.co.za, a LAN IP)
// is never helped by this: classifyHostname still finds no local match for it.
export function isHostedHostRuntime(): boolean {
  return Boolean(process.env.K_SERVICE) && process.env.NODE_ENV !== 'development';
}

export function classifyHostname(
  hostname: string,
  opts: { hostedRuntime: boolean },
): { env: KnownEnv; site: SiteId } | null {
  const host = normaliseHostname(hostname);
  if (host === null) return null;
  for (const env of ENV_ORDER) {
    if (env === 'local' && opts.hostedRuntime) continue;
    const table = ENV_HOSTS[env];
    if (Object.hasOwn(table, host)) return { env, site: table[host] };
  }
  return null;
}

const UNKNOWN_CONTEXT: HostContext = { env: 'unknown', site: null };

// Host agreement rule. Entries are the Host value (a comma in it is malformed) plus every
// comma entry of X-Forwarded-Host. An absent header adds nothing; a present one adds its
// entries, even empty ones. A malformed entry or a well-formed name outside the table makes the
// whole result unknown; platform names abstain; the remaining votes must name one pair.
export function hostContext(input: {
  host?: string | null;
  forwardedHost?: string | null;
  hostedRuntime: boolean;
}): HostContext {
  const names: string[] = [];
  if (typeof input.host === 'string') {
    if (input.host.includes(',')) return { ...UNKNOWN_CONTEXT };
    names.push(input.host);
  }
  if (typeof input.forwardedHost === 'string') names.push(...input.forwardedHost.split(','));
  const pairs = new Map<string, { env: KnownEnv; site: SiteId }>();
  for (const name of names) {
    if (normaliseHostname(name) === null) return { ...UNKNOWN_CONTEXT };
    if (isPlatformHostname(name)) continue;
    const found = classifyHostname(name, { hostedRuntime: input.hostedRuntime });
    if (!found) return { ...UNKNOWN_CONTEXT };
    pairs.set(`${found.env}/${found.site}`, found);
  }
  if (pairs.size !== 1) return { ...UNKNOWN_CONTEXT };
  const [only] = pairs.values();
  return { env: only.env, site: only.site };
}

export function originsFor(env: KnownEnv): { saoc: string; nos: string } {
  if (env === 'local') {
    return {
      saoc: process.env.NEXT_PUBLIC_SAOC_SITE_URL || `http://localhost:${LOCAL_PORT}`,
      nos: process.env.NEXT_PUBLIC_NOS_SITE_URL || `http://nos.localhost:${LOCAL_PORT}`,
    };
  }
  return { ...ENV_ORIGINS[env] };
}

export function canonicalRedirectOrigin(hostname: string): string | null {
  return normaliseHostname(hostname) === WWW_HOST ? APEX_ORIGIN : null;
}

export function crossSiteHref(target: SiteId, path: string): string {
  const rooted = path.startsWith('/') ? path : `/${path}`;
  // The site root has no trailing slash: Next strips it with a 308 of its own, so
  // '/go/nos/' would cost a second redirect before the hop to the show origin.
  return `${CROSS_SITE_PREFIX}/${target}${rooted === '/' ? '' : rooted}`;
}

export function resolveCrossSiteHop(
  pathname: string,
  search: string,
  env: DeployEnv,
): string | null {
  if (env === 'unknown') return null;
  const match = CROSS_SITE_PATTERN.exec(pathname);
  if (!match) return null;
  const target: SiteId = match[1] === 'nos' ? 'nos' : 'saoc';
  const rest = `/${(match[2] ?? '').replace(/^\/+/, '')}`;
  return `${originsFor(env)[target]}${rest}${search}`;
}

export function wallPolicy(env: DeployEnv, publicLaunchFlag: string | undefined): WallPolicy {
  switch (env) {
    case 'live': {
      const open = publicLaunchFlag === FLAG_ON;
      return { prompt: !open, acceptCredentials: true, noindex: !open };
    }
    case 'beta':
      return { prompt: true, acceptCredentials: true, noindex: true };
    case 'local':
      return { prompt: false, acceptCredentials: true, noindex: true };
    default:
      return { prompt: true, acceptCredentials: false, noindex: true };
  }
}

export function paymentModeFor(env: DeployEnv, livePaymentsFlag: string | undefined): PaymentMode {
  if (env === 'live') return livePaymentsFlag === FLAG_ON ? 'live' : 'off';
  if (env === 'beta' || env === 'local') return 'sandbox';
  return 'off';
}

export function ozowKeyNames(mode: GatewayMode): {
  siteCode: string;
  privateKey: string;
  apiKey: string;
} {
  return mode === 'live'
    ? { siteCode: 'OZOW_SITE_CODE', privateKey: 'OZOW_PRIVATE_KEY', apiKey: 'OZOW_API_KEY' }
    : {
        siteCode: 'OZOW_SANDBOX_SITE_CODE',
        privateKey: 'OZOW_SANDBOX_PRIVATE_KEY',
        apiKey: 'OZOW_SANDBOX_API_KEY',
      };
}

// PayFast is never used live (CLAUDE.md), so live has no key names.
export function payfastKeyNames(
  mode: GatewayMode,
): { merchantId: string; merchantKey: string; passphrase: string } | null {
  return mode === 'live'
    ? null
    : {
        merchantId: 'PAYFAST_SANDBOX_MERCHANT_ID',
        merchantKey: 'PAYFAST_SANDBOX_MERCHANT_KEY',
        passphrase: 'PAYFAST_SANDBOX_PASSPHRASE',
      };
}

export function ozowIsTestField(mode: GatewayMode): 'true' | 'false' {
  return mode === 'sandbox' ? 'true' : 'false';
}

export function issuedInTestModeFor(mode: GatewayMode): boolean {
  return mode === 'sandbox';
}

export function sandboxAmountOverrideAllowed(mode: GatewayMode): boolean {
  return mode === 'sandbox';
}

// The notice's IsTest must equal the mode whose key verified it. Missing or odd values fail.
export function ozowNoticeIsTestMatches(
  mode: GatewayMode,
  rawIsTest: string | null | undefined,
): boolean {
  if (typeof rawIsTest !== 'string') return false;
  return rawIsTest.toLowerCase() === ozowIsTestField(mode);
}

// false is a live record; true or a missing field is a beta record; anything else (null,
// 'false', 0, ...) is malformed and belongs to no environment.
export function envOfPaymentRecord(issuedInTestMode: unknown): 'live' | 'beta' | 'unknown' {
  if (issuedInTestMode === false) return 'live';
  if (issuedInTestMode === true || issuedInTestMode === undefined) return 'beta';
  return 'unknown';
}

export function orderModeMatches(orderIssuedInTestMode: unknown, mode: GatewayMode): boolean {
  return envOfPaymentRecord(orderIssuedInTestMode) === (mode === 'live' ? 'live' : 'beta');
}

// One rule: a payment record is LIVE only when its stamp is exactly `false`. Every other value
// (true, missing, malformed) belongs to beta and local and is never shown on live. This is the
// rule the dashboard counts follow (live by equality, beta as all minus live).
export function paymentRecordVisibleIn(env: DeployEnv, issuedInTestMode: unknown): boolean {
  if (env === 'unknown') return false;
  return (issuedInTestMode === false) === (env === 'live');
}

// Capacity counting: a malformed record, or an unknown request env, holds its seat everywhere.
export function paymentRecordHoldsSeatIn(env: DeployEnv, issuedInTestMode: unknown): boolean {
  if (env === 'unknown' || envOfPaymentRecord(issuedInTestMode) === 'unknown') return true;
  return paymentRecordVisibleIn(env, issuedInTestMode);
}

export function formRecordStamp(env: KnownEnv): 'live' | 'beta' {
  return env === 'live' ? 'live' : 'beta';
}

// One rule: a form record is LIVE only when its stamp is exactly 'live'. Records with no stamp
// (written before the split), a beta stamp or a malformed stamp belong to beta and local.
export function envOfFormRecord(deployEnv: unknown): 'live' | 'beta' {
  return deployEnv === 'live' ? 'live' : 'beta';
}

/** True when two form records belong to the same environment (both live, or both beta). */
export function formRecordsShareEnv(a: unknown, b: unknown): boolean {
  return envOfFormRecord(a) === envOfFormRecord(b);
}

export function formRecordVisibleIn(env: DeployEnv, deployEnv: unknown): boolean {
  if (env === 'unknown') return false;
  return (envOfFormRecord(deployEnv) === 'live') === (env === 'live');
}

// The door has its own unknown state: the identity mapping.
export function checkinEnvFor(env: DeployEnv): DeployEnv {
  return env;
}

// The one door rule: only a beta or local door admits test-stamped tickets; live and unknown
// doors are in live mode. The unknown value decides nothing at the online door: the hosts
// branch refuses an unknown environment (503, nothing read or written) before this is used.
export function doorIsLiveMode(env: DeployEnv): boolean {
  const doorEnv = checkinEnvFor(env);
  return doorEnv !== 'beta' && doorEnv !== 'local';
}

/**
 * True when the door must decide nothing for this request environment: online check-in, the door
 * list and the offline upload all refuse an unknown environment before any read or write
 * (goldens/interfaces.md F3 "Amended 5 Dec"). The one place the three routes ask.
 */
export function doorRefusesEnvironment(env: DeployEnv): env is 'unknown' {
  return checkinEnvFor(env) === 'unknown';
}

export function adminNoticeAudience(env: DeployEnv): 'full' | 'owner' | 'none' {
  if (env === 'live') return 'full';
  return env === 'unknown' ? 'none' : 'owner';
}

export function mailAllowed(env: DeployEnv, sentTodayInEnv: number): boolean {
  if (env === 'live') return true;
  if (env === 'beta' || env === 'local') {
    return Number.isFinite(sentTodayInEnv) && sentTodayInEnv < BETA_DAILY_MAIL_CAP;
  }
  return false;
}
