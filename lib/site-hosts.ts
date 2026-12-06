// lib/site-hosts.ts
// Mission nos-site-split F1 — the one place that knows which origin is the SAOC site and which is
// the National Orchid Show (NOS) site. The two sites are one Next.js app routed by host (proxy.ts),
// so every absolute URL, canonical, sitemap entry and cross-link is built from here.
//
// Edge-safe and pure: it reads only `process.env`, imports only lib/deploy-env.ts (itself pure,
// imports nothing), and is used from proxy.ts
// (Edge runtime), Server Components, route handlers and Node-side URL builders alike.
//
// Origins: NEXT_PUBLIC_SAOC_SITE_URL and NEXT_PUBLIC_NOS_SITE_URL. The localhost dev defaults apply
// only when NODE_ENV !== 'production'. In production an unset variable throws, lazily inside the
// origin functions (not at module load), naming the variable. SITE_URL never feeds an origin: it is
// a hosted.app URL on App Hosting and would put raw hosted.app links on the public site.

import { hostContext, isHostedHostRuntime, type SiteId } from '@/lib/deploy-env';

export type Site = SiteId;

const SAOC_DEV_ORIGIN = 'http://localhost:3002';
const NOS_DEV_ORIGIN = 'http://nos.localhost:3002';

function stripTrailingSlashes(origin: string): string {
  return origin.replace(/\/+$/, '');
}

function configured(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? stripTrailingSlashes(trimmed) : null;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function originFrom(variable: string, value: string | undefined, devOrigin: string): string {
  const set = configured(value);
  if (set) return set;
  if (isProduction()) throw new Error(`${variable} must be set in production (site origin)`);
  return devOrigin;
}

export function saocOrigin(): string {
  return originFrom('NEXT_PUBLIC_SAOC_SITE_URL', process.env.NEXT_PUBLIC_SAOC_SITE_URL, SAOC_DEV_ORIGIN);
}

export function nosOrigin(): string {
  return originFrom('NEXT_PUBLIC_NOS_SITE_URL', process.env.NEXT_PUBLIC_NOS_SITE_URL, NOS_DEV_ORIGIN);
}

/**
 * Which site a request host belongs to, for RENDERING only. Pass `x-forwarded-host` when present,
 * else `host`. Delegates to `hostContext` (lib/deploy-env.ts), the one host table: only exact table
 * names are classified, there is no `nos.*` prefix match, and a spoofed or unknown host reads as
 * 'saoc'. That fallback is safe because proxy.ts has already answered an unknown host with 401
 * before any page renders.
 */
export function siteForHost(host: string | null): Site {
  const context = hostContext({
    host: null,
    forwardedHost: host,
    hostedRuntime: isHostedHostRuntime(),
  });
  return context.site ?? 'saoc';
}

export function saocUrl(path: string): string {
  return `${saocOrigin()}${path}`;
}

export function nosUrl(path: string): string {
  return `${nosOrigin()}${path}`;
}
