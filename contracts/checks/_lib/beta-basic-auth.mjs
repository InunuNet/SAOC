// Basic auth for browser-driven checks that open a walled beta host.
//
// Playwright's `httpCredentials` answers only a 401 that carries WWW-Authenticate. The beta
// hosts no longer send that header (they show the styled sign-in card instead), so a browser page
// given `httpCredentials` is never authenticated and silently lands on the sign-in card.
// `send: 'always'` does not help: it applies to APIRequestContext only, not to browser pages.
// This helper adds `Authorization: Basic` itself, and only on requests to an allowed host.
//
// Allowed hosts are fixed: the two beta hosts, and a loopback host the caller names in
// `extraHosts` (a local server whose wall still issues a challenge). Any other name in
// `extraHosts` throws, so BASE_URL=https://saoc.co.za can never carry the beta secret to live.
//
// Paths: on an allowed host the header still stays off every path that does not need it. The
// Firebase sign-in paths under /__/ matter most: next.config.ts proxies them to
// saoc-webapp.firebaseapp.com and Next copies the request headers upstream, so a header on
// /__/auth/iframe would be handed to Google. The other credential-free paths are the ones the wall
// lets through anyway for a GET (webhooks, open build files, email logos). The lists
// below repeat proxy.ts and lib/beta-wall/policy.ts by hand, because a plain .mjs cannot import
// them; lib/beta-wall/beta-basic-auth.test.ts compares them with the real proxy and next.config.ts
// and fails when they drift.
//
// Redirects: Playwright (Chromium) does not run a route handler for a redirect hop; it resends
// the header overrides of the first request (playwright-core 1.63, coreBundle.js:36249-36257).
// A response from an allowed host that redirects elsewhere would therefore carry the header
// along. The beta hosts only redirect to a beta host or a relative path (proved by
// lib/beta-wall/beta-basic-auth.test.ts).
// ACCEPTED RESIDUAL (lead ruling, 2026-12-12): a redirect from a loopback host carries the header
// to its target, which only leaves loopback when the local server's NEXT_PUBLIC_SAOC_SITE_URL or
// NEXT_PUBLIC_NOS_SITE_URL was deliberately pointed at another host, in practice one of our own
// sites and not a third party; preventing it would mean route.fetch plus fulfil, whose error call
// logs print the Authorization value, a larger risk than this one.

export const BETA_HOSTNAMES = Object.freeze(['beta.saoc.co.za', 'beta.nos.saoc.co.za']);
// The intro line of the sign-in card (app/beta-wall/sign-in/BetaWallSignIn.tsx).
export const BETA_SIGN_IN_INTRO =
  'This is the test version of the website. Please sign in to continue.';

const LOOPBACK_HOSTNAMES = Object.freeze(['localhost', '127.0.0.1', '[::1]']);
const LOCALHOST_SUBDOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.localhost$/;
const BARE_IPV6_LOOPBACK = '::1';
const ALLOWED_HOSTS_TEXT =
  'beta.saoc.co.za, beta.nos.saoc.co.za and loopback (localhost, 127.0.0.1, [::1], *.localhost)';

// A path segment "__" anywhere marks the Firebase namespace that next.config.ts proxies off-host.
const FIREBASE_SEGMENT = /(^|\/)__(\/|$)/;
// proxy.ts EXEMPT_PATHS (exact match). /api/beta-wall/session is not here: the wall opens it for
// POST only, the helper cannot see the method, and contract A27 pins the header on it.
const WALL_EXEMPT_PATHS = Object.freeze([
  '/api/tickets/itn',
  '/api/tickets/ozow-itn',
  '/api/vendors/stand-payment/payfast-itn',
  '/api/vendors/stand-payment/ozow-itn',
  '/api/revalidate',
  '/api/admin/reconcile-orders',
  '/api/csp-report',
]);
// policy.ts isBetaWallOpenPath: a build file, unless its path has '..', '%', a backslash or '//'.
const OPEN_BUILD_FILE_PREFIX = '/_next/static/';
const NOT_A_BUILD_FILE = /\.\.|%|\\|\/\//;
// proxy.ts isPublicEmailLogo.
const PUBLIC_EMAIL_LOGO = /^\/images\/email\/[A-Za-z0-9._-]+\.(png|jpe?g|webp|gif|svg)$/;

// Names are matched exactly as URL.hostname spells them (lower case, no root dot); nothing is
// tidied up, so an upper-case or dotted spelling is refused. The one mapping: IPv6 loopback may be
// given bare, and is compared in the bracketed form URL.hostname returns.
function canonicalHostname(hostname) {
  const name = String(hostname);
  return name === BARE_IPV6_LOOPBACK ? `[${BARE_IPV6_LOOPBACK}]` : name;
}

export function isBetaHost(hostname) {
  return BETA_HOSTNAMES.includes(canonicalHostname(hostname));
}

export function isLoopbackHost(hostname) {
  const name = canonicalHostname(hostname);
  return LOOPBACK_HOSTNAMES.includes(name) || LOCALHOST_SUBDOMAIN.test(name);
}

/** The only hosts that may ever receive the beta Basic credentials. */
export function isBasicAuthHost(hostname) {
  return isBetaHost(hostname) || isLoopbackHost(hostname);
}

export function basicAuthHeader(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

// Judged on the decoded, lower-cased path with slashes collapsed: Next matches its rewrites
// case-insensitively. A path that cannot be decoded is treated as inside the namespace, because
// it cannot be shown to be outside it.
function isFirebaseNamespacePath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  return FIREBASE_SEGMENT.test(decoded.toLowerCase().replace(/\\/g, '/').replace(/\/{2,}/g, '/'));
}

/** True for a path that must never carry the credentials, on any host. */
export function isCredentialFreePath(pathname) {
  if (isFirebaseNamespacePath(pathname)) return true;
  if (WALL_EXEMPT_PATHS.includes(pathname)) return true;
  if (pathname.startsWith(OPEN_BUILD_FILE_PREFIX)) return !NOT_A_BUILD_FILE.test(pathname);
  return PUBLIC_EMAIL_LOGO.test(pathname) && !pathname.includes('..');
}

// A beta host gets the header over https only, so it never travels in clear text.
function mayCarryCredentials(requestUrl, hosts) {
  const url = new URL(requestUrl);
  const hostname = canonicalHostname(url.hostname);
  if (!hosts.has(hostname)) return false;
  if (isCredentialFreePath(url.pathname)) return false;
  return url.protocol === 'https:' || isLoopbackHost(hostname);
}

function assertAllowedExtraHosts(extraHosts) {
  if (!Array.isArray(extraHosts)) throw new TypeError('applyBetaBasicAuth: extraHosts must be an array');
  const refused = extraHosts.filter((host) => !isBasicAuthHost(host));
  if (refused.length === 0) return;
  throw new Error(
    `applyBetaBasicAuth: refusing to send the beta Basic credentials to ${JSON.stringify(refused)}. ` +
      `Only ${ALLOWED_HOSTS_TEXT} may receive them. To run against a host that needs no ` +
      'credentials, leave BETA_BASIC_AUTH_USER and BETA_BASIC_AUTH_PASSWORD unset.',
  );
}

/**
 * Install a route on a Playwright BrowserContext that adds the Basic header to requests to a beta
 * host, and to a loopback host named in `extraHosts`, except on a credential-free path. Every
 * other request continues untouched.
 * Throws, before any route is installed, when `extraHosts` names a host that is neither loopback
 * nor a beta host. Does nothing (returns false) when either credential is empty.
 */
export async function applyBetaBasicAuth(context, username, password, extraHosts = []) {
  if (!username || !password) return false;
  assertAllowedExtraHosts(extraHosts);
  const header = basicAuthHeader(username, password);
  const hosts = new Set([...BETA_HOSTNAMES, ...extraHosts.map(canonicalHostname)]);
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (!mayCarryCredentials(request.url(), hosts)) {
      await route.continue();
      return;
    }
    await route.continue({ headers: { ...request.headers(), authorization: header } });
  });
  return true;
}

/**
 * Throws when the page is the beta sign-in card. The beta wall answers a page request whose Basic
 * credentials it refuses with that card and status 200, so a status check alone passes on it.
 * Call it after every navigation, before reading or photographing the page.
 */
export async function assertNotBetaSignInCard(page) {
  const html = await page.content();
  if (!html.includes(BETA_SIGN_IN_INTRO)) return;
  throw new Error(
    'the beta sign-in card was served instead of the page: the beta wall refused the Basic ' +
      'credentials (wrong or stale BETA_BASIC_AUTH_USER / BETA_BASIC_AUTH_PASSWORD?)',
  );
}
