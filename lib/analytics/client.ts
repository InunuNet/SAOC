// The only code that sends GA events. Every call is wrapped so analytics can never break a page.
import { buildEvent, notFoundLocation, sanitisePageLocation, sanitiseReferrer, sanitiseOutboundUrl } from './sanitise';

export interface BrowserLike {
  origin: string;
  hostname: string;
  pathname: string;
  referrer: string;
  title: string;
}

export interface AnalyticsClientOptions {
  gtag: (...args: unknown[]) => void;
  browser: () => BrowserLike;
  isLiveHost: (hostname: string) => boolean;
  ownOrigins: readonly string[];
  isFunnelSuppressed?: () => boolean;
  isNotFound?: () => boolean;
}

const FUNNEL = ['begin_checkout', 'add_payment_info', 'purchase'];

export function createAnalyticsClient(opts: AnalyticsClientOptions) {
  let lastLocation = '';
  let first = true;

  function current() {
    const b = opts.browser();
    if (!opts.isLiveHost(b.hostname)) return null;
    return { b, page: opts.isNotFound?.() ? notFoundLocation(b.origin) : sanitisePageLocation(b.origin, b.pathname) };
  }

  // Analytics must never break a page: a missing, blocked or throwing gtag (offline, ad blocker) is silent.
  function send(...args: unknown[]): boolean {
    try {
      opts.gtag(...args);
      return true;
    } catch {
      return false;
    }
  }

  function pageImpl(): boolean {
    const cur = current();
    if (!cur) return false;
    // Same templated location as the last page_view (a query change, a Studio or admin in-page route): nothing.
    if (cur.page.location === lastLocation) return false;
    const referrer = first ? sanitiseReferrer(cur.b.referrer, opts.ownOrigins) : lastLocation;
    first = false;
    const params = { page_location: cur.page.location, page_referrer: referrer, page_title: cur.page.title };
    send('set', params);
    const ok = send('event', 'page_view', params);
    lastLocation = cur.page.location;
    return ok;
  }

  function trackImpl(name: string, params: unknown): boolean {
    const cur = current();
    if (!cur || cur.page.staff) return false;
    if (FUNNEL.includes(name) && opts.isFunnelSuppressed?.()) return false;
    const ev = buildEvent(name, params);
    if (!ev) return false;
    return send('event', ev.name, ev.params);
  }

  function silent(fn: () => boolean): boolean {
    try {
      return fn();
    } catch {
      return false;
    }
  }

  return {
    page: (): boolean => silent(pageImpl),
    track: (name: string, params: unknown): boolean => silent(() => trackImpl(name, params)),
    outbound: (href: string): boolean =>
      silent(() => {
        const origin = sanitiseOutboundUrl(href, opts.ownOrigins);
        if (!origin || opts.ownOrigins.includes(origin)) return false;
        return trackImpl('outbound_click', { link_origin: origin });
      }),
  };
}
