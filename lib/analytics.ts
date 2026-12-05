// Google Analytics 4 gate and snippet. Pure and edge-safe: imports only lib/deploy-env.ts.
//
// Owner ruling (Brad, 5 Dec): GA4 with standard cookies and no consent banner, one stream for
// saoc.co.za and nos.saoc.co.za. One deploy serves live and beta, so the tag loads only when the
// browser host is exactly one of the LIVE hosts in the host table (lib/deploy-env.ts ENV_HOSTS),
// never beta, dev or local, and never on the admin, studio or door surfaces.

import { ENV_HOSTS, normaliseHostname } from '@/lib/deploy-env';
import { nosPath } from '@/lib/nos-paths';

// A GA4 measurement ID is public by design (it ships in every page's HTML), not a secret.
export const GA_MEASUREMENT_ID = 'G-HY8N215P91';

// Never analysed: non-public surfaces, and pages whose URL carries a booking reference, recovery
// or payment token, or an unsubscribe token in the query (page_location would send it to Google).
// The NOS host serves /national-show/* at clean paths (lib/nos-paths.ts) and usePathname() returns
// the browser path, so every internal /national-show/... entry is excluded in both forms, on both
// hosts. /vsp is the short return alias of /national-show/vendors/payment/status.
const INTERNAL_EXCLUDED_PREFIXES: readonly string[] = [
  '/tickets/confirmation',
  '/tickets/recover',
  '/tickets/order',
  '/tickets/cancelled',
  '/national-show/vendors/register',
  '/national-show/vendors/payment',
  '/national-show/vendors/photos',
  '/unsubscribe',
  '/newsletter/unsubscribe',
];

const NON_PUBLIC_PREFIXES: readonly string[] = [
  '/admin',
  '/studio',
  '/door',
  '/vsp',
  ...INTERNAL_EXCLUDED_PREFIXES,
  ...INTERNAL_EXCLUDED_PREFIXES.map((prefix) => nosPath(prefix)),
];

// gtag honours window['ga-disable-<ID>'] = true by sending nothing, including Enhanced
// measurement history page_views. Used when a client navigation leaves the gate.
export function disableFlagName(): string {
  return `ga-disable-${GA_MEASUREMENT_ID}`;
}

// Sets the opt-out flag on `target` (window in the browser): true when sending is not allowed.
export function applyAnalyticsGate(target: Record<string, unknown>, allowed: boolean): void {
  target[disableFlagName()] = !allowed;
}

function underPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isAnalyticsPath(pathname: string): boolean {
  const path = pathname.toLowerCase();
  return !NON_PUBLIC_PREFIXES.some((prefix) => underPrefix(path, prefix));
}

export function isLiveAnalyticsHost(hostname: string): boolean {
  const host = normaliseHostname(hostname);
  return host !== null && Object.hasOwn(ENV_HOSTS.live, host);
}

export function shouldLoadAnalytics(hostname: string, pathname: string): boolean {
  return isLiveAnalyticsHost(hostname) && isAnalyticsPath(pathname);
}

export function gtagLoaderSrc(): string {
  return `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`;
}

export function gtagInlineScript(): string {
  // No linker or cookie_domain: 'auto' puts _ga on .saoc.co.za, shared by saoc and nos hosts.
  return (
    'window.dataLayer=window.dataLayer||[];' +
    'function gtag(){dataLayer.push(arguments);}' +
    "gtag('js',new Date());" +
    // send_page_view false: the automatic page_view would carry the full URL (query and hash).
    // Page views are sent by hand, only when the gate is open and with page_location stripped:
    // this first one here, later ones by createPageViewTracker.
    `gtag('config','${GA_MEASUREMENT_ID}',{send_page_view:false});` +
    "gtag('event','page_view',{page_location:location.origin+location.pathname," +
    'page_title:document.title});'
  );
}

export interface PageViewParams {
  page_location: string;
  page_title: string;
}

// page_location is origin + pathname: never a query string or hash.
export function pageViewParams(
  location: { origin: string; pathname: string },
  title: string,
): PageViewParams {
  return { page_location: `${location.origin}${location.pathname}`, page_title: title };
}

// Sends the page_view for every client-side route change while the gate is open. The first open
// route is skipped on purpose: the inline script already sent it when the tag loaded. A closed
// gate sends nothing, however the visitor got there.
export function createPageViewTracker(send: (params: PageViewParams) => void) {
  let tagLoaded = false;
  return {
    route(
      allowed: boolean,
      location: { origin: string; pathname: string },
      title: string,
    ): void {
      if (!allowed) return;
      if (!tagLoaded) {
        tagLoaded = true;
        return;
      }
      send(pageViewParams(location, title));
    },
  };
}
