// Google Analytics 4 gate and snippet. Pure and edge-safe: imports only lib/deploy-env.ts.
//
// Owner ruling (Brad, 5 Dec): GA4 with standard cookies and no consent banner, one stream for
// saoc.co.za and nos.saoc.co.za. One deploy serves live and beta, so the tag loads only when the
// browser host is exactly one of the LIVE hosts in the host table (lib/deploy-env.ts ENV_HOSTS),
// never beta, dev or local, and only on the ALLOWLISTED public content routes below.

import { ENV_HOSTS } from '@/lib/deploy-env';
import { nosPath } from '@/lib/nos-paths';
import { SAOC_ONLY_EXACT, SAOC_ONLY_PREFIXES, SHOW_PREFIXES, isUnderAny } from '@/lib/site-routes';

type Site = 'saoc' | 'nos';

// A GA4 measurement ID is public by design (it ships in every page's HTML), not a secret.
export const GA_MEASUREMENT_ID = 'G-HY8N215P91';

// ALLOWLIST of public content routes (internal form). Anything not listed never loads the tag:
// admin, studio, door, every form (contact, vendor apply/register/payment, plant-entry form, event
// submit, ticket purchase and speakers-partner), every token or booking-reference page
// (confirmation, recover, order, cancelled, unsubscribe), gated pages (media kit, members) and the
// catch-all CMS routes. The NOS host serves /national-show/* at clean paths (lib/nos-paths.ts) and
// usePathname() returns the browser path, so each national-show entry is matched in both forms.
const PUBLIC_EXACT_PATHS: readonly string[] = [
  '/',
  '/about',
  '/societies',
  '/judging',
  '/events',
  '/photo-credits',
  '/memorandum-of-incorporation',
  '/privacy',
  '/terms',
  '/refunds',
  '/tickets',
  '/national-show',
  '/national-show/about',
  '/national-show/archive',
  '/national-show/conferences',
  '/national-show/faq',
  '/national-show/international-guests',
  '/national-show/photo-credits',
  '/national-show/plan-your-visit',
  '/national-show/plant-entry',
  '/national-show/programme',
  '/national-show/symposium',
  '/national-show/tickets',
  '/national-show/vendors',
  '/national-show/what-to-expect',
  '/national-show/workshops',
  '/national-show/wosa-conference',
];

// Dynamic public routes, one segment deep: /societies/<slug>, /events/<slug>,
// /national-show/archive/<year>. A slug is lowercase letters, digits and single hyphens, so
// anything percent-encoded (/events/%73ubmit) never matches. It must not be 'submit' (a form) and
// must not look like a reference: a `ref` prefix, a run of 6 or more digits, or a hex token of 8
// or more characters (booking references, tokens).
const NOS_ARCHIVE_YEAR_ROUTE = /^\/archive\/\d{4}$/;
const SLUG_ROUTE = /^\/(?:societies|events)\/([^/]+)$/;
const SLUG_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REFERENCE_LIKE = /^ref(?:$|-|\d)|\d{6,}|(?:^|-)[a-f0-9]{8,}(?:$|-)/;
const RESERVED_SLUGS: readonly string[] = ['submit'];

function isPublicSlugRoute(path: string, site: Site): boolean {
  if (site !== 'saoc') return false;
  const slug = SLUG_ROUTE.exec(path)?.[1];
  if (slug === undefined) return false;
  return SLUG_SHAPE.test(slug) && !RESERVED_SLUGS.includes(slug) && !REFERENCE_LIKE.test(slug);
}

// One allowlist per site, matching what proxy.ts serves: the SAOC host redirects the show paths
// (SHOW_PREFIXES) to NOS, and the NOS host redirects the SAOC-only trees to SAOC and serves the show
// at clean paths. A path only counts on the host that serves it, so /programme (NOS) is not
// public on saoc.co.za, where it is a 404.
function isSaocOnly(path: string): boolean {
  return SAOC_ONLY_EXACT.has(path) || isUnderAny(path, SAOC_ONLY_PREFIXES);
}

const SITE_PATHS: Readonly<Record<Site, readonly string[]>> = {
  saoc: PUBLIC_EXACT_PATHS.filter((path) => !isUnderAny(path, SHOW_PREFIXES)),
  nos: [...new Set(PUBLIC_EXACT_PATHS.filter((path) => !isSaocOnly(path)).map(nosPath))],
};
const SITE_PATH_SETS: Readonly<Record<Site, ReadonlySet<string>>> = {
  saoc: new Set(SITE_PATHS.saoc),
  nos: new Set(SITE_PATHS.nos),
};

// Every host in the host table (live, beta, local) with its site; unknown hosts have none.
function siteOfHost(hostname: string): Site | null {
  for (const table of Object.values(ENV_HOSTS)) {
    if (Object.hasOwn(table, hostname)) return table[hostname];
  }
  return null;
}

const HOST_SITES: Readonly<Record<string, Site>> = Object.fromEntries(
  Object.values(ENV_HOSTS).flatMap((table) => Object.entries(table)),
);

// The allowlist as shown in the PR body: every exact path of both sites.
export function publicAnalyticsPaths(): readonly string[] {
  return [...new Set([...SITE_PATHS.saoc, ...SITE_PATHS.nos])].sort();
}

// gtag honours window['ga-disable-<ID>'] = true by sending nothing, including Enhanced
// measurement history page_views. Used when a client navigation leaves the gate.
export function disableFlagName(): string {
  return `ga-disable-${GA_MEASUREMENT_ID}`;
}

// Sets the opt-out flag on `target` (window in the browser): true when sending is not allowed.
export function applyAnalyticsGate(target: Record<string, unknown>, allowed: boolean): void {
  target[disableFlagName()] = !allowed;
}

function normalisePath(pathname: string): string {
  const path = pathname.toLowerCase();
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function isRecordRoute(path: string, site: Site): boolean {
  return site === 'saoc' ? SLUG_ROUTE.test(path) : NOS_ARCHIVE_YEAR_ROUTE.test(path);
}

export function isAnalyticsPath(pathname: string, site: Site): boolean {
  const path = normalisePath(pathname);
  if (SITE_PATH_SETS[site].has(path)) return true;
  if (isPublicSlugRoute(path, site)) return true;
  return site === 'nos' && NOS_ARCHIVE_YEAR_ROUTE.test(path);
}

// The site of a live host (saoc.co.za, www.saoc.co.za, nos.saoc.co.za); null for any other host.
// Fails closed: the name must equal a canonical table entry exactly, with no trailing dot, no port
// and no capitals. location.host is that form (it keeps a non-default port, which then fails), and the inline script does the same exact
// lookup, so the gate, the inline script and the tracker can never disagree about a host.
function liveSite(hostname: string): Site | null {
  return Object.hasOwn(ENV_HOSTS.live, hostname) ? ENV_HOSTS.live[hostname] : null;
}

// The DOM flag the server renders (components/analytics/AnalyticsMarker.tsx): "allow" from a dynamic
// page whose record was found, "block" from every not-found page.
export const ANALYTICS_MARKER_ATTR = 'data-analytics';
export type AnalyticsMarker = 'allow' | 'block';

// Dynamic routes whose path alone cannot tell a real record from a made-up one: they load the tag
// only when the page itself rendered the "allow" marker, so a 404 on them loads nothing.
export function requiresRecordMarker(pathname: string, site: Site): boolean {
  return isRecordRoute(normalisePath(pathname), site);
}

// marker: what the rendered page carries, null for none. Fails closed: a not-found render ("block")
// loads nothing on any path, and a record route without "allow" loads nothing.
export function shouldLoadAnalytics(
  hostname: string,
  pathname: string,
  marker: AnalyticsMarker | null = null,
): boolean {
  const site = liveSite(hostname);
  if (site === null || !isAnalyticsPath(pathname, site)) return false;
  if (marker === 'block') return false;
  return !requiresRecordMarker(pathname, site) || marker === 'allow';
}

export function gtagLoaderSrc(): string {
  return `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`;
}

// A same-origin referrer keeps origin + pathname only when that pathname is on the static
// allowlist; any other path, and every cross-origin referrer, is cut to its origin. So no query,
// hash, token, reference or non-public path reaches Google. Empty for none or garbage.
export function sanitiseReferrer(referrer: string, origin: string): string {
  try {
    const url = new URL(referrer);
    if (url.origin !== origin) return url.origin;
    // Only a static allowlisted path is kept. A record path (/events/<slug>) could be a 404 whose
    // slug is a booking reference, and the next page cannot tell, so it is cut to the origin.
    // The allowlist entry itself is sent, never the visitor-supplied spelling (/ABOUT, /about/).
    const path = normalisePath(url.pathname);
    const site = siteOfHost(new URL(origin).host);
    return site !== null && SITE_PATH_SETS[site].has(path) ? `${url.origin}${path}` : url.origin;
  } catch {
    return '';
  }
}

// Browser-side copy of sanitiseReferrer for the inline script, as a function declaration that
// carries the allowlist; analytics.test.ts holds both to the same results.
const INLINE_REFERRER_FN =
  `function saocReferrer(){try{var s=${JSON.stringify(HOST_SITES)},t=${JSON.stringify(SITE_PATHS)},` +
  'u=new URL(document.referrer),p=u.pathname.toLowerCase();' +
  'if(p.length>1&&p.charAt(p.length-1)==="/")p=p.slice(0,-1);' +
  'if(u.origin!==location.origin)return u.origin;' +
  'var a=t[s[location.host]];' +
  'return a&&a.indexOf(p)>-1?u.origin+p:u.origin}catch(e){return ""}}' +
  // Canonical page path: lower case, no trailing slash. The gate has already matched this form.
  'function saocPath(){var p=location.pathname.toLowerCase();' +
  'if(p.length>1&&p.charAt(p.length-1)==="/")p=p.slice(0,-1);return location.origin+p}';

export function gtagInlineScript(): string {
  // No linker or cookie_domain: 'auto' puts _ga on .saoc.co.za, shared by saoc and nos hosts.
  const params =
    'page_location:saocPath(),' +
    'page_referrer:saocReferrer()';
  return (
    'window.dataLayer=window.dataLayer||[];' +
    `${INLINE_REFERRER_FN}` +
    'function gtag(){dataLayer.push(arguments);}' +
    "gtag('js',new Date());" +
    // send_page_view false: the automatic page_view would carry the full URL (query and hash).
    // page_location and page_referrer are set on config too, so session_start, first_visit,
    // scroll and click never inherit location.href. Google signals and ad personalisation off.
    `gtag('config','${GA_MEASUREMENT_ID}',{send_page_view:false,${params},` +
    'allow_google_signals:false,allow_ad_personalization_signals:false});' +
    `gtag('event','page_view',{${params},page_title:document.title});`
  );
}

export interface PageViewParams {
  page_location: string;
  page_referrer: string;
  page_title: string;
}

interface RouteLocation {
  origin: string;
  pathname: string;
}

// page_location is origin + pathname: never a query string or hash.
export function pageViewParams(
  location: RouteLocation,
  referrer: string,
  title: string,
): PageViewParams {
  return {
    page_location: `${location.origin}${normalisePath(location.pathname)}`,
    page_referrer: referrer,
    page_title: title,
  };
}

// Sends the page_view for every client-side route change while the gate is open.
// - The first open route is skipped on purpose: the inline script already sent it when the tag
//   loaded.
// - A route is its pathname. A query-only or hash-only change (/events?a=1 to /events?a=2) is NOT a
//   new page view: filters and tokens in the query would otherwise inflate the counts.
// - Repeating the same path is a no-op, which also makes React Strict Mode's second effect run
//   harmless.
// - A closed gate sends nothing and forgets the path, so re-entering the same page counts again.
export function createPageViewTracker(send: (params: PageViewParams) => void) {
  let started = false;
  let lastPath: string | null = null;
  let lastLocation: string | null = null;
  return {
    route(allowed: boolean, location: RouteLocation, title: string): void {
      if (!allowed) {
        lastPath = null;
        return;
      }
      if (location.pathname === lastPath) return;
      const previous = lastLocation;
      lastPath = location.pathname;
      lastLocation = `${location.origin}${location.pathname}`;
      if (!started) {
        started = true;
        return;
      }
      send(pageViewParams(location, sanitiseReferrer(previous ?? '', location.origin), title));
    },
  };
}
