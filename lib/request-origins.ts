// lib/request-origins.ts
// Live/beta split F3 — the origins a request's own environment links to. Every link put in an
// email or a redirect by a request handler is built from here, so a beta request mails beta links
// and a live request mails live links. Server only (reads request headers; Node or Edge).
//
// An unknown host never reaches a handler (proxy.ts answers it 401), so the live fallback below is
// reached only by an exempt webhook path carrying a platform-only host. Those paths build no mail
// links from this helper.

import { originsFor, type KnownEnv, type SiteId } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';

const FALLBACK_ENV: KnownEnv = 'live';

export interface RequestOrigins {
  env: KnownEnv;
  saoc: string;
  nos: string;
}

export function requestOrigins(request: { headers: { get(name: string): string | null } }): RequestOrigins {
  const { env } = hostContextOfHeaders(request.headers);
  const known: KnownEnv = env === 'unknown' ? FALLBACK_ENV : env;
  return { env: known, ...originsFor(known) };
}

export function requestSiteUrl(
  request: { headers: { get(name: string): string | null } },
  site: SiteId,
  path: string,
): string {
  return `${requestOrigins(request)[site]}${path}`;
}
