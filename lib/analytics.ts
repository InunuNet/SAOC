// Google Analytics 4 bootstrap. Pure and edge-safe: imports only lib/deploy-env.ts.
//
// Owner ruling (Brad, 5 Dec, widened 6 Dec): GA4 with standard cookies and no consent banner, one
// stream for saoc.co.za and nos.saoc.co.za, on every page including the staff tools. One deploy serves
// live and beta, so the tag loads only when the browser host is exactly one of the LIVE hosts in the
// host table (lib/deploy-env.ts ENV_HOSTS), never beta, dev, preview or local.
//
// Safety does not come from skipping pages. Every location, referrer, title and event parameter that
// reaches Google is built from the route table and the closed event schema in lib/analytics/
// (docs/analytics.md). This file only holds the measurement ID, the host gate, the loader URL and the
// two bootstrap commands; lib/analytics/client.ts is the only other code that talks to gtag.

import { ENV_HOSTS } from '@/lib/deploy-env';

// A GA4 measurement ID is public by design (it ships in every page's HTML), not a secret.
export const GA_MEASUREMENT_ID = 'G-HY8N215P91';

// Rendered by every not-found page. The client reads it and reports `/[not-found]`, so a typed path
// (a name, a booking reference) is never sent as a location.
export const ANALYTICS_NOT_FOUND_ATTR = 'data-analytics-not-found';

// Rendered by a page that shows test or sandbox data. The client then drops the checkout funnel events.
export const ANALYTICS_TEST_ATTR = 'data-analytics-test';

// True only for a canonical live host. Fails closed: the name must equal a host-table entry exactly,
// with no trailing dot, no port and no capitals. location.host is that form (it keeps a non-default
// port, which then fails).
export function isLiveAnalyticsHost(host: string): boolean {
  return Object.hasOwn(ENV_HOSTS.live, host);
}

type GtagWindow = Window & { dataLayer?: unknown[]; saocGtagReady?: boolean };

// gtag.js reads commands from dataLayer and only recognises an `arguments` object, never an array.
// Calling through the queue means a command sent before the loader has arrived is not lost.
export function sendGtag(...args: unknown[]): void {
  const target = window as GtagWindow; // cast: dataLayer is a gtag global, not in lib.dom
  target.dataLayer = target.dataLayer ?? [];
  Reflect.apply(pushArguments, target.dataLayer, args);
}

function pushArguments(this: unknown[]): void {
  // eslint-disable-next-line prefer-rest-params -- gtag.js only accepts an arguments object
  this.push(arguments);
}

// Sends the two bootstrap commands once per page load: the clock and the config. No page_view here (the
// client sends the only page_view, with a templated location), no user_id, no user properties. Google
// signals and ad personalisation are off.
export function bootstrapGtag(): void {
  const target = window as GtagWindow; // cast: saocGtagReady is our own flag on window
  if (target.saocGtagReady === true) return;
  target.saocGtagReady = true;
  sendGtag('js', new Date());
  sendGtag('config', GA_MEASUREMENT_ID, {
    send_page_view: false,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
  });
}
