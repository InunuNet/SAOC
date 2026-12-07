'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';

import { bootstrapGtag, isLiveAnalyticsHost } from '@/lib/analytics';
import { browserClientOptions, isNotFound } from '@/lib/analytics/browser';
import { createAnalyticsClient } from '@/lib/analytics/client';
import { installCollectGuard, type GuardTarget } from '@/lib/analytics/collect-guard';

// The collect guard goes in when this module loads, before any component renders and so before the
// loader below can exist. It stays in on every host (beta, preview and local included): only a live host
// sends, but a hit that does get made is always scrubbed. The Tag import follows the install on purpose,
// so the order of the two is plain in the source.
if (typeof window !== 'undefined') {
  // cast: Window is structurally the GuardTarget the guard wraps (navigator, fetch, XHR, image src)
  installCollectGuard(window as unknown as GuardTarget);
}

import { GoogleAnalyticsTag } from '@/components/analytics/GoogleAnalyticsTag';

const noSubscription = () => () => {};
const browserIsLive = () => isLiveAnalyticsHost(window.location.host);
// Server snapshot: no host is known, so the tag never renders on the server and hydration matches.
const serverIsLive = () => false;

// Mounted once in the root layout, so every route of both sites reports: public pages, ticket and vendor
// flows, and the admin, door and studio tools. There is no path exclusion; lib/analytics/sanitise.ts
// turns each route into a template and staff routes send page views only. The one page_view source is
// the client below (the stream's own history page_view is switched off in GA).
export function GoogleAnalytics() {
  const pathname = usePathname();
  const live = useSyncExternalStore(noSubscription, browserIsLive, serverIsLive);
  const [client] = useState(() =>
    createAnalyticsClient({ ...browserClientOptions(), isNotFound })
  );

  useEffect(() => {
    if (live) bootstrapGtag();
  }, [live]);

  // Runs after every committed route change; the client dedupes an unchanged templated location, so a
  // query-only change, Strict Mode's repeated effect and the studio's in-page routes send nothing.
  useEffect(() => {
    if (live) client.page();
  }, [client, live, pathname]);

  return live ? <GoogleAnalyticsTag /> : null;
}
