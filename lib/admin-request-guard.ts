// lib/admin-request-guard.ts
// Cross-site request guard for state-changing admin API calls (round 2, A-RISK 1).
//
// The admin session cookie is SameSite=Strict, but "same site" means the registrable domain, so
// a sibling host on saoc.co.za (the old Joomla site, old cPanel subdomains) is the same site and
// its pages can send a credentialed text/plain POST with no preflight. This guard refuses such a
// request: the browser-set `Sec-Fetch-Site` must be `same-origin`, or, when the browser sends no
// such header, the `Origin` must be one of the two origins of the request's own environment (originsFor of
// the host vote). /admin is host-neutral, so every host may host it, but never across environments.
//
// A request with neither header is a non-browser client and passes (see isSameSiteAdminRequest).
// reconcile-orders (bearer secret) does not call this guard.

import { NextResponse } from 'next/server';

import { originsFor, type DeployEnv } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { nosOrigin, saocOrigin } from '@/lib/site-hosts';

const GUARDED_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SAME_ORIGIN = 'same-origin';
// Local dev origins on any port (dev servers move between ports): localhost and nos.localhost.
const DEV_LOCAL_ORIGIN = /^http:\/\/(?:nos\.)?localhost(?::\d{1,5})?$/;

// Outside production the configured dev origins are allowed too (local `pnpm dev` hosts).
function configuredDevOrigins(): string[] {
  const origins: string[] = [];
  for (const read of [saocOrigin, nosOrigin]) {
    try {
      origins.push(read().toLowerCase());
    } catch {
      // Unset: that origin is simply not allowed.
    }
  }
  return origins;
}

// A live page must never drive a beta admin write or the reverse: the allowed origins are exactly
// the two origins of the environment THIS request arrived on (decided by the host vote in
// lib/deploy-env.ts hostContext). An unknown environment allows nothing.
function environmentOf(request: Request): DeployEnv {
  // Server runtimes always send Host; the URL host is the fallback for a Request built without it.
  const headers = {
    get: (name: string) =>
      name === 'host'
        ? (request.headers.get('host') ?? new URL(request.url).host)
        : request.headers.get(name),
  };
  return hostContextOfHeaders(headers).env;
}

function isAllowedOrigin(origin: string, request: Request): boolean {
  const normalised = origin.toLowerCase();
  const env = environmentOf(request);
  if (env === 'unknown') return false;
  const own = originsFor(env);
  if ([own.saoc, own.nos].some((allowed) => allowed.toLowerCase() === normalised)) return true;
  if (env !== 'local' || process.env.NODE_ENV === 'production') return false;
  return configuredDevOrigins().includes(normalised) || DEV_LOCAL_ORIGIN.test(normalised);
}

/** True when the request may reach a state-changing admin handler. */
export function isSameSiteAdminRequest(request: Request): boolean {
  if (!GUARDED_METHODS.has(request.method.toUpperCase())) return true;
  return passesSiteCheck(request);
}

/** The site check itself, whatever the method. */
function passesSiteCheck(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null) return fetchSite.trim().toLowerCase() === SAME_ORIGIN;

  const origin = request.headers.get('origin');
  // Neither header: a non-browser client. This guard defends against cross-site request forgery,
  // which needs a browser, and every browser that can attach the admin cookie sends Origin on a
  // cross-origin POST/PUT/PATCH/DELETE (and Sec-Fetch-Site on secure contexts). Such a request
  // still needs a valid session cookie and passes the normal auth and role checks. Same rule as
  // Go 1.25 net/http CrossOriginProtection and the OWASP Fetch Metadata fallback. `Origin: null`
  // is a present, non-matching Origin and stays refused.
  if (origin === null) return true;
  return isAllowedOrigin(origin.trim(), request);
}

/**
 * Returns the 403 response (the admin routes' existing `{ error: 'Forbidden' }` shape) when the
 * request is cross-site, else null. Call it first in every state-changing admin handler.
 */
export function refuseCrossSiteAdminRequest(request: Request): NextResponse | null {
  if (isSameSiteAdminRequest(request)) return null;
  console.warn('[admin] refused cross-site admin request', {
    method: request.method,
    secFetchSite: request.headers.get('sec-fetch-site'),
    origin: request.headers.get('origin'),
  });
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
}

/**
 * The same refusal for a GET that returns door data (the door list download): a cross-site
 * read of the list is refused even though it is not state-changing. A request with neither
 * header is a non-browser client and passes, exactly as for the write routes.
 */
export function refuseCrossSiteAdminReadRequest(request: Request): NextResponse | null {
  if (passesSiteCheck(request)) return null;
  console.warn('[admin] refused cross-site admin read request', {
    method: request.method,
    secFetchSite: request.headers.get('sec-fetch-site'),
    origin: request.headers.get('origin'),
  });
  return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
}
