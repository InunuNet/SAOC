'use client';

import { usePathname } from 'next/navigation';
import { useSyncExternalStore } from 'react';

import { GoogleAnalyticsTag } from '@/components/analytics/GoogleAnalyticsTag';
import { shouldLoadAnalytics } from '@/lib/analytics';

const noSubscription = () => () => {};
const browserHostname = () => window.location.hostname;
// Server snapshot: no host is known, so the tag never renders on the server and hydration matches.
const serverHostname = () => null;

// Client-side gate on purpose: live and beta share one deploy, so the host is known only per
// request, and reading it server-side in the root layout would make every page dynamic.
export function GoogleAnalytics() {
  const pathname = usePathname();
  const hostname = useSyncExternalStore(noSubscription, browserHostname, serverHostname);

  if (hostname === null || !shouldLoadAnalytics(hostname, pathname)) return null;
  return <GoogleAnalyticsTag />;
}
