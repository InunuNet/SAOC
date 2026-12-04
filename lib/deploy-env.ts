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
const APEX_ORIGIN = 'https://saoc.co.za';

// The one host table. Exact hostnames only, never a prefix or suffix match.
export const ENV_HOSTS: Readonly<Record<KnownEnv, Readonly<Record<string, SiteId>>>> = {
  live: { 'saoc.co.za': 'saoc', 'www.saoc.co.za': 'saoc', 'nos.saoc.co.za': 'nos' },
  beta: { 'beta.saoc.co.za': 'saoc', 'beta-nos.saoc.co.za': 'nos' },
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
  live: { saoc: 'https://saoc.co.za', nos: 'https://nos.saoc.co.za' },
  beta: { saoc: 'https://beta.saoc.co.za', nos: 'https://beta-nos.saoc.co.za' },
};

const ENV_ORDER: readonly KnownEnv[] = ['live', 'beta', 'local'];

// Trim, lower case, drop :port, drop one trailing dot. A bracketed [v6] literal is kept.
export function normaliseHostname(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    host = close === -1 ? host : host.slice(0, close + 1);
  } else {
    const colon = host.indexOf(':');
    if (colon !== -1) host = host.slice(0, colon);
  }
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

export function classifyHostname(
  hostname: string,
  opts: { hostedRuntime: boolean },
): { env: KnownEnv; site: SiteId } | null {
  const host = normaliseHostname(hostname);
  if (host === '') return null;
  for (const env of ENV_ORDER) {
    if (env === 'local' && opts.hostedRuntime) continue;
    const table = ENV_HOSTS[env];
    if (Object.hasOwn(table, host)) return { env, site: table[host] };
  }
  return null;
}

const UNKNOWN_CONTEXT: HostContext = { env: 'unknown', site: null };

// Host agreement rule: classify Host and every X-Forwarded-Host entry, drop unrecognised
// names, and require exactly one distinct {env, site} pair. Anything else is unknown.
export function hostContext(input: {
  host?: string | null;
  forwardedHost?: string | null;
  hostedRuntime: boolean;
}): HostContext {
  const names: string[] = [];
  if (typeof input.host === 'string') names.push(input.host);
  if (typeof input.forwardedHost === 'string') names.push(...input.forwardedHost.split(','));
  const pairs = new Map<string, { env: KnownEnv; site: SiteId }>();
  for (const name of names) {
    const found = classifyHostname(name, { hostedRuntime: input.hostedRuntime });
    if (found) pairs.set(`${found.env}/${found.site}`, found);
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
  return `${CROSS_SITE_PREFIX}/${target}${path.startsWith('/') ? path : `/${path}`}`;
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

// Only a boolean false marks a live order; anything else (legacy, null, strings) is a test order.
export function orderModeMatches(orderIssuedInTestMode: unknown, mode: GatewayMode): boolean {
  return mode === 'live' ? orderIssuedInTestMode === false : orderIssuedInTestMode !== false;
}

export function envOfPaymentRecord(issuedInTestMode: unknown): 'live' | 'beta' {
  return issuedInTestMode === false ? 'live' : 'beta';
}

export function paymentRecordVisibleIn(env: DeployEnv, issuedInTestMode: unknown): boolean {
  if (env === 'unknown') return false;
  return envOfPaymentRecord(issuedInTestMode) === (env === 'live' ? 'live' : 'beta');
}

export function formRecordStamp(env: KnownEnv): 'live' | 'beta' {
  return env === 'live' ? 'live' : 'beta';
}

// Records written before the split carry no stamp and count as live.
export function formRecordVisibleIn(env: DeployEnv, deployEnv: unknown): boolean {
  if (env === 'unknown') return false;
  const stamp = deployEnv === 'beta' ? 'beta' : 'live';
  return stamp === (env === 'live' ? 'live' : 'beta');
}

// The door reads an unknown host as live, the stricter side.
export function checkinEnvFor(env: DeployEnv): 'live' | 'beta' | 'local' {
  return env === 'beta' || env === 'local' ? env : 'live';
}

export function adminNoticeAudience(env: DeployEnv): 'full' | 'owner' {
  return env === 'live' ? 'full' : 'owner';
}

export function mailAllowed(env: DeployEnv, sentTodayInEnv: number): boolean {
  if (env === 'live') return true;
  if (env === 'beta' || env === 'local') {
    return Number.isFinite(sentTodayInEnv) && sentTodayInEnv < BETA_DAILY_MAIL_CAP;
  }
  return false;
}
