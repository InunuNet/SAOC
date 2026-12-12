// proxy.ts (repo root)
// Mission beta-password-wall F1 — Next 16 canonical proxy convention (the file
// every request to this backend runs through before any route handler;
// `middleware.ts` / `export function middleware` is the deprecated pre-16 alias —
// see node_modules/next/dist/server/web/types.d.ts's own `@deprecated` tags on
// NextMiddleware/MiddlewareConfig in favour of NextProxy/ProxyConfig, and
// node_modules/next/dist/server/next-server.js:1193's
// `middlewareModule.proxy || middlewareModule.middleware || middlewareModule`,
// which is why this file exports a function named `proxy`, not `middleware`).
// Runs on every path — no `config.matcher` export, Next's documented default
// behaviour when one is absent is "every request" — covering "every page and
// asset" per Brad's instruction. Live/beta split (docs/live-beta-split.md): the
// request host picks the environment (lib/deploy-env.ts), and `wallPolicy` says
// what each environment gets. Live stays walled until SITE_PUBLIC_LAUNCH is
// explicitly 'true' (never lifting itself as a side effect of a DNS migration,
// the 2026-10-06 override), beta is always walled and never indexed, and an
// unknown host (a *.hosted.app name on its own, a spoofed or disagreeing host) is 401.
//
// Next 16 runs the proxy on the Node runtime
// (node_modules/next/dist/build/analysis/get-page-static-info.js:598-601), but this file keeps to
// Web-standard globals (`crypto.subtle`, `atob`, `TextEncoder`) so it stays portable: never
// `node:crypto`'s `timingSafeEqual` or `Buffer`, and never the Admin SDK (the beta pass is checked
// with Web Crypto only, lib/beta-wall/pass-cookie.ts).
import { getSecret } from '@/lib/secrets';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { ADMIN_PATH_HEADER } from '@/lib/admin-login-redirect';
import { isBetaWallConfigured } from '@/lib/beta-public-launch';
import { BETA_PASS_COOKIE, verifyBetaPass } from '@/lib/beta-wall/pass-cookie';
import {
  BETA_SIGN_IN_PATH,
  betaPassHost,
  isBetaWallOpenPath,
  isDocumentNavigation,
} from '@/lib/beta-wall/policy';
import {
  canonicalRedirectOrigin,
  classifyHostname,
  hostContext,
  isHostedHostRuntime,
  isPlatformHostname,
  normaliseHostname,
  originsFor,
  resolveCrossSiteHop,
  wallPolicy,
  type HostContext,
  type KnownEnv,
  type SiteId,
} from '@/lib/deploy-env';
import { NOS_INTERNAL_PREFIX, nosPath } from '@/lib/nos-paths';
import {
  MOI_PATH,
  PLANT_ENTRY_PATH,
  SAOC_ONLY_EXACT,
  SAOC_ONLY_PREFIXES,
  SHOW_PREFIXES,
  isUnder,
  isUnderAny,
} from '@/lib/site-routes';

// Exact-match only — never a prefix/startsWith check. A prefix match would also
// exempt /api/tickets/itn-evil or (pre-URL-normalisation) a traversal attempt like
// /api/revalidate/../admin; Set.has() on the runtime-normalised pathname cannot be
// fooled by either shape. These 7 are the only routes that cannot send a Basic
// Auth header (server-to-server webhooks, plus /api/csp-report: browsers post violation reports
// without credentials, and it stores only aggregated counts) and already verify their own
// signature/secret independently — see docs/beta-password-wall.md.
const EXEMPT_PATHS = new Set<string>([
  '/api/tickets/itn',
  '/api/tickets/ozow-itn',
  '/api/vendors/stand-payment/payfast-itn',
  '/api/vendors/stand-payment/ozow-itn',
  '/api/revalidate',
  '/api/admin/reconcile-orders',
  '/api/csp-report',
]);

// Exact prefixes with the trailing slash, so /__/authx or /__/auth itself never match.
const FIREBASE_AUTH_PROXY_PREFIXES = ['/__/auth/', '/__/firebase/'];

export function isFirebaseAuthProxyPath(pathname: string): boolean {
  if (pathname.includes('..')) return false;
  return FIREBASE_AUTH_PROXY_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

// Case-insensitive, because Next matches rewrites case-insensitively: /__/AUTH/... still reaches
// the upstream rewrite even though the bypass above is case-sensitive.
const FIREBASE_AUTH_GUARD_PREFIXES = ['/__/auth', '/__/firebase'];

// A path under the Firebase prefixes that carries '%' (encoded dots or slashes, which the rewrite's
// new URL() would decode into a traversal), '..', a backslash or '//' is never a real Firebase
// handler path. Refused on every host before the wall, so the rewrite cannot be steered upstream.
// The same goes for a path the rewrite would still match (another letter case, or the bare
// prefix, which `:path*` matches) but the bypass below would not: it would reach the upstream
// through the normal routing with its cookies intact, so it is refused too.
export function isMalformedFirebaseAuthPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  const prefix = FIREBASE_AUTH_GUARD_PREFIXES.find((p) => lower.startsWith(p));
  if (prefix === undefined) return false;
  const rest = lower.slice(prefix.length);
  const matchedByRewrite = rest === '' || rest.startsWith('/');
  if (matchedByRewrite && !isFirebaseAuthProxyPath(pathname)) return true;
  return (
    lower.includes('%') || lower.includes('..') || lower.includes('\\') || rest.includes('//')
  );
}

// Credentials the browser sends to our own host. next.config.ts proxies the Firebase paths to
// another origin, and Next forwards the request headers it holds once this proxy has answered, so
// these are removed first: the beta pass cookie, the admin session cookie and a Basic header the
// browser still has cached never leave the site. The handler page, its scripts and init.json are
// static files that read none of them.
const FIREBASE_UPSTREAM_STRIPPED_HEADERS = ['cookie', 'authorization', 'proxy-authorization'];

function firebaseUpstreamPassThrough(request: NextRequest): Response {
  const headers = new Headers(request.headers);
  for (const name of FIREBASE_UPSTREAM_STRIPPED_HEADERS) headers.delete(name);
  return NextResponse.next({ request: { headers } });
}

export function isExemptPath(pathname: string): boolean {
  return EXEMPT_PATHS.has(pathname);
}

// Email logos: Gmail's image proxy fetches them unauthenticated, so a mail sent from beta
// (whose logo URLs are built from beta's own origin, emails/_shared/EmailShell.tsx) shows a broken
// image behind the Basic-auth wall. The same files are already public on live, so exposing them
// on beta reveals nothing new. Matched strictly against the pathname: one flat file directly under
// /images/email/, an image extension, nothing else. Encoded dots or slashes (%2e, %2f) contain
// '%', double slashes and '..' contain characters outside the class, and the query string is not
// part of the pathname, so none of them can widen the match. GET and HEAD only.
const PUBLIC_EMAIL_LOGO = /^\/images\/email\/[A-Za-z0-9._-]+\.(png|jpe?g|webp|gif|svg)$/;
const PUBLIC_EMAIL_LOGO_METHODS = new Set<string>(['GET', 'HEAD']);

export function isPublicEmailLogo(pathname: string, method: string | undefined): boolean {
  if (method === undefined || !PUBLIC_EMAIL_LOGO_METHODS.has(method)) return false;
  // '..' inside a file name is never a real logo; refuse it rather than reason about clients.
  if (pathname.includes('..')) return false;
  return PUBLIC_EMAIL_LOGO.test(pathname);
}

// Firebase App Hosting puts Cloud CDN in front of this server, and a CDN hit never
// reaches proxy() at all. So while the wall is up, no response may be storable by
// a shared cache — otherwise one authenticated load of an ISR page (which Next
// emits as `s-maxage=60, stale-while-revalidate=...`) is replayed to anonymous
// visitors from the edge (observed live on beta, 2026-10-06). Two independent
// mechanisms, both from Cloud CDN's documented "never cached" list
// (https://firebase.google.com/docs/app-hosting/optimize-cache):
//   1. Cache-Control private/no-store. Next copies proxy headers onto the response
//      before rendering and only sets its own Cache-Control when none exists
//      (node_modules/next/dist/server/send-payload.js:60,
//      server/lib/router-server.js:394), so this survives on pages, static files
//      and API routes.
//   2. A Set-Cookie marker. Some paths overwrite Cache-Control after proxy runs —
//      the image optimizer always sets `public, max-age=...`
//      (server/image-optimizer.js:1180), and the ImageResponse at app/og sets its own. A
//      route handler's headers do NOT beat the proxy's: Next appends them only when the
//      header is not already on the response (server/send-response.js:60-66), so the /og
//      case is covered by this cookie alone. Cloud CDN never caches a response carrying
//      Set-Cookie, whatever its Cache-Control says. The value carries no data.
// `Vary: Authorization` is deliberately NOT used: Next replaces Vary on every page
// (build/templates/app-page.js:446) and image response, so it would be absent
// exactly where it mattered. Both mechanisms lift with SITE_PUBLIC_LAUNCH, at
// runtime, restoring Next's own caching headers.
export const WALL_CACHE_CONTROL = 'private, no-store, max-age=0';
export const WALL_MARKER_COOKIE = 'saoc_beta_wall=1; Path=/; HttpOnly; Secure; SameSite=Lax';

// Static assets that passed the wall may be cached by the visitor's own browser. Still `private`
// (never `public`, no s-maxage) and still carrying the Set-Cookie marker, so Cloud CDN stores
// nothing. Unauthenticated requests never reach this: the 401 keeps WALL_CACHE_CONTROL.
// One hour, no `immutable`, on purpose: a missing asset (a new-revision page asking an old Cloud
// Run instance for a chunk during a rollout) renders a 404 that keeps this header, and a route
// handler cannot override it (see the comment above). One hour bounds how long a browser can
// hold such a miss. Fonts are served from /_next/static/media; there is no /fonts tree.
export const WALL_STATIC_CACHE_CONTROL = 'private, max-age=3600';
const NEXT_STATIC_PREFIX = '/_next/static';
// Only a real image file directly under /images/_opt: a file extension makes the path host-neutral
// (isHostNeutralPath), so it is always a pass-through to the static file, never the NOS rewrite
// to a page render that could 404 and be browser-cached.
const IMAGE_VARIANT_FILE = /^\/images\/_opt\/[^/]+\.(webp|avif|jpe?g|png)$/;

// `next dev` chunks are not content-hashed (the same name is rewritten) and Next's own dev
// no-cache header must win, so browser caching applies to production builds only.
export function wallCacheControlFor(pathname: string, allowed: boolean, isProduction: boolean): string {
  if (!allowed || !isProduction) return WALL_CACHE_CONTROL;
  if (isUnder(pathname, NEXT_STATIC_PREFIX) || IMAGE_VARIANT_FILE.test(pathname)) {
    return WALL_STATIC_CACHE_CONTROL;
  }
  return WALL_CACHE_CONTROL;
}

function applyWallHeaders(response: Response, cacheControl: string): Response {
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Cache-Control', cacheControl);
  response.headers.append('Set-Cookie', WALL_MARKER_COOKIE);
  return response;
}

async function sha256(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

// Constant-time comparison safe for the Edge runtime: both inputs are hashed to a
// fixed 32-byte SHA-256 digest first, so the comparison loop's running time depends
// only on the digest length (always 32), never on the length or content of the real
// secret or of what a caller supplied — no node:crypto.timingSafeEqual available here.
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([sha256(a), sha256(b)]);
  let mismatch = 0;
  for (let i = 0; i < digestA.length; i++) {
    mismatch |= digestA[i] ^ digestB[i];
  }
  return mismatch === 0;
}

export type AuthDecisionInput = {
  pathname: string;
  // Request method; only GET/HEAD on a public email logo path pass without credentials.
  method?: string;
  authorizationHeader: string | null;
  expectedUser: string | undefined;
  expectedPassword: string | undefined;
  isProduction: boolean;
  // True when the environment's wall policy has no prompt (live after launch, local).
  publiclyLaunched: boolean;
  // False for an unknown host: no credential is ever accepted there. Defaults to true.
  acceptCredentials?: boolean;
};

// Pure decision function — no NextRequest/NextResponse dependency, so it is
// directly unit-testable (see e2e/beta-password-wall-decision.spec.ts). Order
// matters:
//   1. The 6 exempt webhook paths always pass, in every environment, on every
//      host, launched or not — they already verify their own signature/secret
//      and cannot send a Basic Auth header at all.
//   2. `acceptCredentials === false` (an unknown host) always denies: no credential is accepted.
//      `publiclyLaunched` passes when true. The caller derives it from `wallPolicy(env,
//      SITE_PUBLIC_LAUNCH)` (lib/deploy-env.ts): only the live environment after the exact
//      SITE_PUBLIC_LAUNCH === 'true' flag (and local) has no prompt; beta never lifts.
//   3. If no credentials are configured (BETA_BASIC_AUTH_USER/PASSWORD unset),
//      FAIL CLOSED in production (no credential could ever be supplied that
//      would satisfy an unconfigured secret, so every request is denied) and
//      bypass in local dev (`pnpm dev`/`pnpm dev:secure`, NODE_ENV !==
//      'production') so it keeps working with zero setup.
//   4. Otherwise, parse the Authorization header as Basic, decode it, and
//      compare both the username and the password with constantTimeEqual —
//      both must match.
export async function decideBasicAuth(input: AuthDecisionInput): Promise<boolean> {
  if (isExemptPath(input.pathname)) return true;
  if (input.acceptCredentials === false) return false;
  if (input.publiclyLaunched) return true;
  if (isPublicEmailLogo(input.pathname, input.method)) return true;

  const credentialsConfigured = isBetaWallConfigured(input.expectedUser, input.expectedPassword);
  if (!credentialsConfigured) {
    return !input.isProduction;
  }

  const header = input.authorizationHeader;
  if (!header || !header.startsWith('Basic ')) return false;

  let decoded: string;
  try {
    decoded = atob(header.slice('Basic '.length));
  } catch {
    return false;
  }
  const separatorIndex = decoded.indexOf(':');
  if (separatorIndex === -1) return false;

  const providedUser = decoded.slice(0, separatorIndex);
  const providedPassword = decoded.slice(separatorIndex + 1);

  const [userMatches, passwordMatches] = await Promise.all([
    constantTimeEqual(providedUser, input.expectedUser as string),
    constantTimeEqual(providedPassword, input.expectedPassword as string),
  ]);
  return userMatches && passwordMatches;
}

// ---------------------------------------------------------------------------
// Host routing (mission nos-site-split F1; golden host-routing.golden.md). One app serves two
// sites: the SAOC site (everything not NOS) and the National Orchid Show site (nos.saoc.co.za).
// It runs AFTER the wall decision above, so a 401 is identical on both hosts and no redirect ever
// leaks the existence of a path to an unauthenticated caller.
// ---------------------------------------------------------------------------
const SITE_HEADER = 'x-site';
const PERMANENT_REDIRECT = 308; // 308, not 301: the method and body survive the hop.

// South African exhibitors was merged into Exhibitors and vendors (mission leeann-content-build, F4).
// Both public spellings of the retired page go straight to the merged page on the NOS origin, from
// either host, so no one lands on a 404 and no chain of hops forms.
const RETIRED_EXHIBITORS_ENTRY_PATHS = new Set<string>(['/exhibitors', '/national-show/exhibitors']);
// The page was then renamed Award Entries -> Plant Entry (Brad, 25 Nov). Old award-entries URLs, and any
// sub-path under them, 308 to /plant-entry in one hop, query string kept.
const RETIRED_AWARD_ENTRIES_BASES = ['/award-entries', '/national-show/award-entries'];
// International guests was removed too (Lee-Ann B8): the page is unlinked, its path 308s to the same page.
const RETIRED_SA_EXHIBITORS_PATHS = new Set<string>([
  '/sa-exhibitors',
  '/national-show/sa-exhibitors',
  '/international-guests',
  '/national-show/international-guests',
]);
const MERGED_VENDORS_PATH = '/vendors';

// The Constitution page is now the Memorandum of Incorporation (mission saoc-content-standard, F2).
// The old path 308s on both hosts, straight to the SAOC origin's new path in one hop.
const RETIRED_CONSTITUTION_PATH = '/constitution';

// Host-neutral: served identically on every host, never redirected or rewritten. /admin and
// /api/admin share one sign-in; /api carries the payment webhooks; /og and /studio are tooling.
const NEUTRAL_PREFIXES = ['/admin', '/api', '/studio', '/og', '/_next'];
const NEUTRAL_EXACT = new Set<string>([
  '/robots.txt',
  '/sitemap.xml',
  '/events.ics',
  '/favicon.ico',
  '/icon.png',
  '/icon1.png',
  '/apple-icon.png',
]);
// The NOS share card lives at /national-show/og; the bare /og route is SAOC's card, so on the NOS
// host the show card keeps its internal path instead of being prefix-stripped.
const NOS_OG_PATH = `${NOS_INTERNAL_PREFIX}/og`;

// Host-neutral content rendered by both sites' chrome (app/(shared)).
const SHARED_EXACT = new Set<string>(['/privacy', '/terms', '/refunds', '/unsubscribe']);
const SHARED_PREFIXES = ['/newsletter'];
// Show routes that exist as short top-level URLs (Ozow caps the cancel URL at 50 characters).
const NOS_TOP_LEVEL_PREFIXES = ['/vsp', '/tickets'];
const NOS_TICKETS_ROOT = '/tickets';
const NOS_TICKETS_BUY_PREFIX = '/tickets/buy';
function hasFileExtension(pathname: string): boolean {
  const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
  return lastSegment.includes('.');
}

export function isHostNeutralPath(pathname: string): boolean {
  return (
    NEUTRAL_EXACT.has(pathname) ||
    isUnderAny(pathname, NEUTRAL_PREFIXES) ||
    hasFileExtension(pathname)
  );
}

type Origins = { saoc: string; nos: string };

function retiredEntryTarget(pathname: string): string | null {
  if (RETIRED_EXHIBITORS_ENTRY_PATHS.has(pathname)) return PLANT_ENTRY_PATH;
  const base = RETIRED_AWARD_ENTRIES_BASES.find((candidate) => isUnder(pathname, candidate));
  return base === undefined ? null : `${PLANT_ENTRY_PATH}${pathname.slice(base.length)}`;
}

function redirectTo(location: string): Response {
  return new Response(null, { status: PERMANENT_REDIRECT, headers: { Location: location } });
}

// Same-host redirect on the NOS site. Location is built from the environment's fixed NOS origin
// (`originsFor`), never from the request's Host or X-Forwarded-Host (both client-controlled), so a
// spoofed host cannot steer it. A proxy redirect must be absolute; Next may relativise it when it
// matches the request.
function redirectWithinNos(request: NextRequest, origins: Origins, pathname: string): Response {
  return redirectTo(`${origins.nos}${pathname}${request.nextUrl.search}`);
}

function rewriteTo(request: NextRequest, pathname: string): Response {
  const target = request.nextUrl.clone();
  target.pathname = pathname;
  return NextResponse.rewrite(target);
}

function routeNosHost(request: NextRequest, origins: Origins): Response {
  const { pathname, search } = request.nextUrl;

  if (RETIRED_SA_EXHIBITORS_PATHS.has(pathname)) return redirectTo(`${origins.nos}${MERGED_VENDORS_PATH}`);
  if (pathname === RETIRED_CONSTITUTION_PATH) return redirectTo(`${origins.saoc}${MOI_PATH}${search}`);
  const entryTarget = retiredEntryTarget(pathname);
  if (entryTarget !== null) return redirectTo(`${origins.nos}${entryTarget}${search}`);
  if (SAOC_ONLY_EXACT.has(pathname) || isUnderAny(pathname, SAOC_ONLY_PREFIXES)) {
    return redirectTo(`${origins.saoc}${pathname}${search}`);
  }
  if (isUnder(pathname, NOS_INTERNAL_PREFIX) && pathname !== NOS_OG_PATH) {
    return redirectWithinNos(request, origins, nosPath(pathname));
  }
  if (pathname === NOS_OG_PATH || SHARED_EXACT.has(pathname) || isUnderAny(pathname, SHARED_PREFIXES)) {
    return NextResponse.next();
  }
  if (pathname === NOS_TICKETS_ROOT || isUnder(pathname, NOS_TICKETS_BUY_PREFIX)) {
    return rewriteTo(request, `${NOS_INTERNAL_PREFIX}${pathname}`);
  }
  if (isUnderAny(pathname, NOS_TOP_LEVEL_PREFIXES)) return NextResponse.next();
  return rewriteTo(request, pathname === '/' ? NOS_INTERNAL_PREFIX : `${NOS_INTERNAL_PREFIX}${pathname}`);
}

function routeSaocHost(request: NextRequest, origins: Origins): Response {
  const { pathname, search } = request.nextUrl;
  if (RETIRED_SA_EXHIBITORS_PATHS.has(pathname)) return redirectTo(`${origins.nos}${MERGED_VENDORS_PATH}`);
  if (pathname === RETIRED_CONSTITUTION_PATH) return redirectTo(`${origins.saoc}${MOI_PATH}${search}`);
  const entryTarget = retiredEntryTarget(pathname);
  if (entryTarget !== null) return redirectTo(`${origins.nos}${entryTarget}${search}`);
  if (isUnderAny(pathname, SHOW_PREFIXES)) return redirectTo(`${origins.nos}${pathname}${search}`);
  return NextResponse.next();
}

// Hands the layouts the requested path so a signed-out /admin visit can come back to it after
// sign-in. Always overwritten, so a client-supplied value never reaches a layout; the layout still
// validates it (lib/admin-login-redirect.ts).
function passThrough(request: NextRequest): Response {
  const { pathname } = request.nextUrl;
  if (pathname !== '/admin' && !pathname.startsWith('/admin/')) return NextResponse.next();
  const headers = new Headers(request.headers);
  headers.set(ADMIN_PATH_HEADER, pathname);
  return NextResponse.next({ request: { headers } });
}

function routeByHost(request: NextRequest, site: SiteId, env: KnownEnv): Response {
  if (isHostNeutralPath(request.nextUrl.pathname)) return passThrough(request);
  const origins = originsFor(env);
  return site === 'nos' ? routeNosHost(request, origins) : routeSaocHost(request, origins);
}

// Host context of this request: the same agreement rule the Server Components use (Host plus every
// X-Forwarded-Host entry). `K_SERVICE` marks the hosted runtime, where local names never classify.
function hostContextOfRequest(request: NextRequest): HostContext {
  return hostContext({
    host: request.headers.get('host'),
    forwardedHost: request.headers.get('x-forwarded-host'),
    hostedRuntime: isHostedHostRuntime(),
  });
}

// The one public host a request names, normalised, or null when the names disagree or none is
// public. A platform name (*.run.app, *.hosted.app) abstains, so a forwarded host is then the
// public one; otherwise Host and every forwarded entry must be the SAME name. lib/deploy-env.ts
// lets an apex and www mix agree (one environment and site); the proxy is stricter: that mix is
// a disagreement, so the redirect target can never be the URL the request already named.
function effectivePublicHost(request: NextRequest): string | null {
  const raw: string[] = [];
  const host = request.headers.get('host');
  if (host !== null) raw.push(host);
  const forwarded = request.headers.get('x-forwarded-host');
  if (forwarded !== null) raw.push(...forwarded.split(','));
  const names = new Set<string>();
  for (const name of raw) {
    const normalised = normaliseHostname(name);
    if (normalised === null) return null;
    if (isPlatformHostname(name)) continue;
    names.add(normalised);
  }
  if (names.size !== 1) return null;
  const [only] = names;
  return only;
}

// A known environment whose public names disagree (apex mixed with www) is unknown: 401.
function strictHostContext(request: NextRequest): HostContext {
  const context = hostContextOfRequest(request);
  if (context.env !== 'unknown' && effectivePublicHost(request) === null) {
    return { env: 'unknown', site: null };
  }
  return context;
}

// The apex origin when the single effective public host is www.saoc.co.za (a fixed value from
// `canonicalRedirectOrigin`, never built from the request), else null.
function wwwRedirectOrigin(request: NextRequest): string | null {
  const host = effectivePublicHost(request);
  return host === null ? null : canonicalRedirectOrigin(host);
}

function withEnvironmentHeaders(
  response: Response,
  context: HostContext,
  noindex: boolean,
  cacheControl: string,
): Response {
  if (context.site !== null) response.headers.set(SITE_HEADER, context.site);
  return noindex ? applyWallHeaders(response, cacheControl) : response;
}

function unauthorised(): Response {
  return applyWallHeaders(
    new Response('Authentication required.', {
      status: 401,
      headers: {
        'WWW-Authenticate': 'Basic realm="SAOC Beta", charset="UTF-8"',
        'Content-Type': 'text/plain; charset=utf-8',
      },
    }),
    WALL_CACHE_CONTROL,
  );
}

// The beta wall without the browser's own prompt: the same body and headers as unauthorised(), minus
// WWW-Authenticate (that header is what makes a browser draw its grey password box). Unknown hosts
// keep unauthorised() and its challenge.
function betaUnauthorised(): Response {
  return applyWallHeaders(
    new Response('Authentication required.', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    }),
    WALL_CACHE_CONTROL,
  );
}

// A beta request that Basic refused (docs/beta-password-wall.md, "Styled sign-in"). Returns null
// when a valid beta pass lets it continue exactly like a Basic pass; otherwise the response:
// an open path passes, a page navigation is rewritten to the sign-in page (address bar unchanged,
// no redirect, no `next` value), anything else is a plain 401.
async function betaWallGate(
  request: NextRequest,
  context: HostContext & { site: SiteId },
  isProduction: boolean,
): Promise<Response | null> {
  const { pathname } = request.nextUrl;
  const verdict = await verifyBetaPass(request.cookies.get(BETA_PASS_COOKIE)?.value, {
    host: betaPassHost(context.site),
    nowMs: Date.now(),
    secret: getSecret('BETA_WALL_SESSION_SECRET'),
  });
  if (verdict.ok) return null;
  if (isBetaWallOpenPath(pathname, request.method)) {
    return withEnvironmentHeaders(
      NextResponse.next(),
      context,
      true,
      wallCacheControlFor(pathname, true, isProduction),
    );
  }
  if (isDocumentNavigation(request.method, request.headers)) {
    const target = request.nextUrl.clone();
    target.pathname = BETA_SIGN_IN_PATH;
    target.search = '';
    return withEnvironmentHeaders(NextResponse.rewrite(target), context, true, WALL_CACHE_CONTROL);
  }
  return withEnvironmentHeaders(betaUnauthorised(), context, true, WALL_CACHE_CONTROL);
}

// Which hosts a server-to-server caller may present on an exempt path. Spec F3 (route-behaviour
// golden HR9): "signature-checked routes pass on every host, unchanged", i.e. host-independent
// of the wall. Narrowed after review: the host names (Host plus every X-Forwarded-Host entry)
// must each be well formed and either a table host (www counts) or a platform name (*.run.app,
// *.hosted.app, which payment providers' proxies and Cloud Scheduler present). A malformed
// name, or a well-formed name that is neither, is 401 even here; so is a request naming no host.
function exemptHostAllowed(request: NextRequest): boolean {
  const hostedRuntime = isHostedHostRuntime();
  const names: string[] = [];
  const host = request.headers.get('host');
  if (host !== null) names.push(host);
  const forwarded = request.headers.get('x-forwarded-host');
  if (forwarded !== null) names.push(...forwarded.split(','));
  if (names.length === 0) return false;
  return names.every((name) => {
    if (normaliseHostname(name) === null) return false;
    if (isPlatformHostname(name)) return true;
    return (
      classifyHostname(name, { hostedRuntime }) !== null || canonicalRedirectOrigin(name) !== null
    );
  });
}

// Order (spec F3): exempt webhook paths pass on every host; www answers 308 to the apex; the
// environment's wall policy decides the prompt, whether credentials count, and noindex/no-store;
// then the /go cross-site hops; then host routing by site. Every redirect target comes from
// `originsFor(env)` or `canonicalRedirectOrigin`, never from a request header or query value.
// An unknown host (disagreeing, malformed, platform-name only, or not in the table) is 401 for
// everything except the exempt paths: no page, no API, no redirect.
export async function proxy(request: NextRequest): Promise<Response> {
  const { pathname, search } = request.nextUrl;
  // The Firebase sign-in handler and its init config (rewritten upstream by next.config.ts): no
  // wall, redirect or host routing, on any host, so the popup and iframe reach the rewrite. They
  // go upstream without the visitor's cookies or Authorization header.
  if (isMalformedFirebaseAuthPath(pathname)) return new NextResponse(null, { status: 400 });
  if (isFirebaseAuthProxyPath(pathname)) return firebaseUpstreamPassThrough(request);
  const isProduction = process.env.NODE_ENV === 'production';
  const context = strictHostContext(request);
  const policy = wallPolicy(context.env, process.env.SITE_PUBLIC_LAUNCH);

  if (isExemptPath(pathname) && exemptHostAllowed(request)) {
    return withEnvironmentHeaders(
      NextResponse.next(),
      context,
      policy.noindex,
      wallCacheControlFor(pathname, true, isProduction),
    );
  }

  const apex = context.env === 'live' ? wwwRedirectOrigin(request) : null;
  if (apex !== null) {
    return withEnvironmentHeaders(
      redirectTo(`${apex}${pathname}${search}`),
      context,
      policy.noindex,
      WALL_CACHE_CONTROL,
    );
  }

  const allowed = await decideBasicAuth({
    pathname,
    method: request.method,
    authorizationHeader: request.headers.get('authorization'),
    expectedUser: getSecret('BETA_BASIC_AUTH_USER'),
    expectedPassword: getSecret('BETA_BASIC_AUTH_PASSWORD'),
    isProduction,
    publiclyLaunched: !policy.prompt,
    acceptCredentials: policy.acceptCredentials,
  });
  if (context.env === 'unknown' || context.site === null) return unauthorised();
  if (!allowed) {
    if (context.env !== 'beta') return unauthorised();
    const refusal = await betaWallGate(request, { ...context, site: context.site }, isProduction);
    if (refusal !== null) return refusal;
  }

  const cacheControl = wallCacheControlFor(pathname, true, isProduction);
  // A hop is made by app/go/[...path]/route.ts: a redirect built here is relativised by Next
  // when its target origin equals the server's own (a local show host hopping to localhost).
  const hop = resolveCrossSiteHop(pathname, search, context.env);
  if (hop !== null) {
    return withEnvironmentHeaders(
      NextResponse.next(),
      context,
      policy.noindex,
      WALL_CACHE_CONTROL,
    );
  }
  return withEnvironmentHeaders(
    routeByHost(request, context.site, context.env),
    context,
    policy.noindex,
    cacheControl,
  );
}
