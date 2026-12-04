// lib/admin-request-guard.ts
// Cross-site request guard for state-changing admin API calls (round 2, A-RISK 1).
//
// The admin session cookie is SameSite=Strict, but "same site" means the registrable domain, so
// a sibling host on saoc.co.za (the old Joomla site, old cPanel subdomains) is the same site and
// its pages can send a credentialed text/plain POST with no preflight. This guard refuses such a
// request: the browser-set `Sec-Fetch-Site` must be `same-origin`, or, when the browser sends no
// such header, the `Origin` must be one of the two configured site origins.
//
// A request with neither header is a non-browser client and passes (see isSameSiteAdminRequest).
// reconcile-orders (bearer secret) does not call this guard.

import { NextResponse } from 'next/server';

import { nosOrigin, saocOrigin } from '@/lib/site-hosts';

const GUARDED_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SAME_ORIGIN = 'same-origin';
// Local dev origins on any port (dev servers move between ports): localhost and nos.localhost.
const DEV_LOCAL_ORIGIN = /^http:\/\/(?:nos\.)?localhost(?::\d{1,5})?$/;

function configuredOrigins(): string[] {
  const origins: string[] = [];
  for (const read of [saocOrigin, nosOrigin]) {
    try {
      origins.push(read().toLowerCase());
    } catch {
      // Unset in production: that origin is simply not allowed; the other still works.
    }
  }
  return origins;
}

function hostHeaderOf(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  return (forwarded || request.headers.get('host') || '').toLowerCase();
}

function isAllowedOrigin(origin: string, request: Request): boolean {
  const normalised = origin.toLowerCase();
  if (configuredOrigins().includes(normalised)) return true;
  if (process.env.NODE_ENV === 'production') return false;
  if (DEV_LOCAL_ORIGIN.test(normalised)) return true;
  // Dev and preview hosts that are not the configured origins (plain-HTTP preview hosts get no
  // Sec-Fetch-Site from the browser): the Origin must be the host this request arrived on.
  try {
    return new URL(normalised).host === hostHeaderOf(request);
  } catch {
    return false;
  }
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
