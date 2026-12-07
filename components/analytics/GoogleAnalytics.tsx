'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';

import { GoogleAnalyticsTag } from '@/components/analytics/GoogleAnalyticsTag';
import {
  ANALYTICS_MARKER_ATTR,
  type AnalyticsMarker,
  applyAnalyticsGate,
  createPageViewTracker,
  shouldLoadAnalytics,
  type PageViewParams,
} from '@/lib/analytics';

const noSubscription = () => () => {};
// location.host, not hostname: it keeps a non-default port, so saoc.co.za:8443 fails the match.
const browserHostname = () => window.location.host;
// Server snapshot: no host is known, so the tag never renders on the server and hydration matches.
const serverHostname = () => null;

// The server-rendered marker (AnalyticsMarker.tsx) is read from the DOM and followed as it changes:
// a client navigation swaps the page, and the marker with it, in the same commit as the pathname.
// "block" wins over "allow" if both are ever present.
const MARKER_SELECTOR = `[${ANALYTICS_MARKER_ATTR}]`;
const serverMarker = (): AnalyticsMarker | null => null;

function subscribeToMarker(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

function readMarker(): AnalyticsMarker | null {
  const values = Array.from(document.querySelectorAll(MARKER_SELECTOR), (element) =>
    element.getAttribute(ANALYTICS_MARKER_ATTR),
  );
  if (values.includes('block')) return 'block';
  return values.includes('allow') ? 'allow' : null;
}

type Gtag =(...args: unknown[]) => void;

function sendPageView(params: PageViewParams): void {
  // cast: gtag is a global defined by the inline script, not in lib.dom
  const gtag = (window as unknown as { gtag?: Gtag }).gtag;
  if (typeof gtag !== 'function') return;
  // 'set' keeps later automatic events (scroll, click) on the sanitised location, not location.href
  gtag('set', { page_location: params.page_location, page_referrer: params.page_referrer });
  gtag('event', 'page_view', params);
}

// Takes the pathname as a prop so tests can mount it without the Next router.
export function GoogleAnalyticsGate({ pathname }: { pathname: string }) {
  const hostname = useSyncExternalStore(noSubscription, browserHostname, serverHostname);

  const marker = useSyncExternalStore(subscribeToMarker, readMarker, serverMarker);

  const allowed = hostname !== null && shouldLoadAnalytics(hostname, pathname, marker);

  // Next keeps the injected script and gtag after a client navigation, so leaving the gate must
  // switch sending off (and entering it again back on).
  // Layout effect: runs in the commit that follows the navigation, before paint, so the flag flips
  // as early as React allows after history.pushState.
  // The effects re-read the marker from the DOM instead of using the render's value: on a client
  // navigation the render still saw the previous page's marker, and the committed DOM is the truth.
  useLayoutEffect(() => {
    if (hostname === null) return;
    const open = shouldLoadAnalytics(hostname, pathname, readMarker());
    // cast: Window has no index signature and gtag's global opt-out flag is not in lib.dom
    applyAnalyticsGate(window as unknown as Record<string, unknown>, open);
  }, [allowed, hostname, pathname]);

  const [tracker] = useState(() => createPageViewTracker(sendPageView));

  // Enhanced measurement's history page_view must be switched off in the GA stream settings; this
  // is the only page_view source in code, and it never fires for a path outside the allowlist.
  // The tracker keys on the pathname, so Strict Mode's repeated effect and query-only changes
  // (no pathname change) do not send a second page_view.
  useEffect(() => {
    const open = hostname !== null && shouldLoadAnalytics(hostname, pathname, readMarker());
    tracker.route(open, { origin: window.location.origin, pathname }, document.title);
  }, [tracker, allowed, hostname, pathname]);

  if (!allowed) return null;
  return <GoogleAnalyticsTag />;
}

// Client-side gate on purpose: live and beta share one deploy, so the host is known only per
// request, and reading it server-side in the root layout would make every page dynamic.
export function GoogleAnalytics() {
  return <GoogleAnalyticsGate pathname={usePathname()} />;
}
