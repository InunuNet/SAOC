'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';

import { GoogleAnalyticsTag } from '@/components/analytics/GoogleAnalyticsTag';
import { applyAnalyticsGate, createPageViewTracker, shouldLoadAnalytics } from '@/lib/analytics';

const noSubscription = () => () => {};
const browserHostname = () => window.location.hostname;
// Server snapshot: no host is known, so the tag never renders on the server and hydration matches.
const serverHostname = () => null;

// Client-side gate on purpose: live and beta share one deploy, so the host is known only per
// request, and reading it server-side in the root layout would make every page dynamic.
export function GoogleAnalytics() {
  const pathname = usePathname();
  const hostname = useSyncExternalStore(noSubscription, browserHostname, serverHostname);

  const allowed = hostname !== null && shouldLoadAnalytics(hostname, pathname);

  // Next keeps the injected script and gtag after a client navigation, so leaving the gate must
  // switch sending off (and entering it again back on).
  // Layout effect: runs in the commit that follows the navigation, before paint, so the flag flips
  // as early as React allows after history.pushState.
  useLayoutEffect(() => {
    if (hostname === null) return;
    // cast: Window has no index signature and gtag's global opt-out flag is not in lib.dom
    applyAnalyticsGate(window as unknown as Record<string, unknown>, allowed);
  }, [allowed, hostname]);

  const [tracker] = useState(() =>
    createPageViewTracker((params) => {
      // cast: gtag is a global defined by the inline script, not in lib.dom
      const gtag = (window as unknown as { gtag?: (...args: unknown[]) => void }).gtag;
      if (typeof gtag === 'function') gtag('event', 'page_view', params);
    }),
  );

  // Enhanced measurement's history page_view must be switched off in the GA stream settings; this
  // is the only page_view source in code, and it never fires for an excluded path.
  useEffect(() => {
    tracker.route(allowed, window.location, document.title);
  }, [tracker, allowed, pathname]);

  if (!allowed) return null;
  return <GoogleAnalyticsTag />;
}
