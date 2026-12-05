// Google Analytics 4 gate and snippet. Pure and edge-safe: imports only lib/deploy-env.ts.
//
// Owner ruling (Brad, 5 Dec): GA4 with standard cookies and no consent banner, one stream for
// saoc.co.za and nos.saoc.co.za. One deploy serves live and beta, so the tag loads only when the
// browser host is exactly one of the LIVE hosts in the host table (lib/deploy-env.ts ENV_HOSTS),
// never beta, dev or local, and never on the admin, studio or door surfaces.

import { ENV_HOSTS, normaliseHostname } from '@/lib/deploy-env';

// A GA4 measurement ID is public by design (it ships in every page's HTML), not a secret.
export const GA_MEASUREMENT_ID = 'G-HY8N215P91';

// gtag linker: one visit across the two live origins counts as one session.
export const GA_LINKER_DOMAINS: readonly string[] = ['saoc.co.za', 'nos.saoc.co.za'];

const NON_PUBLIC_PREFIXES: readonly string[] = ['/admin', '/studio', '/door'];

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
  const config = JSON.stringify({ linker: { domains: GA_LINKER_DOMAINS } });
  return (
    'window.dataLayer=window.dataLayer||[];' +
    'function gtag(){dataLayer.push(arguments);}' +
    "gtag('js',new Date());" +
    `gtag('config','${GA_MEASUREMENT_ID}',${config});`
  );
}
