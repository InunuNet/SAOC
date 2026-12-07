// Browser wiring for createAnalyticsClient: where the page facts, the host gate and the DOM markers
// come from. Client-only; nothing here runs on the server.

import {
  ANALYTICS_NOT_FOUND_ATTR,
  ANALYTICS_TEST_ATTR,
  isLiveAnalyticsHost,
  sendGtag,
} from '@/lib/analytics';
import type { AnalyticsClientOptions } from '@/lib/analytics/client';
import { OWN_ORIGINS } from '@/lib/analytics/collect-guard';

function hasMarker(attribute: string): boolean {
  return document.querySelector(`[${attribute}]`) !== null;
}

// True on every not-found page: the client then reports the fixed /[not-found] location.
export function isNotFound(): boolean {
  return hasMarker(ANALYTICS_NOT_FOUND_ATTR);
}

export function browserClientOptions(): AnalyticsClientOptions {
  return {
    gtag: sendGtag,
    browser: () => ({
      origin: window.location.origin,
      // location.host keeps a non-default port, so saoc.co.za:8443 fails the live-host match.
      hostname: window.location.host,
      pathname: window.location.pathname,
      referrer: document.referrer,
      title: document.title,
    }),
    isLiveHost: isLiveAnalyticsHost,
    ownOrigins: OWN_ORIGINS,
    isFunnelSuppressed: () => hasMarker(ANALYTICS_TEST_ATTR),
    isNotFound,
  };
}
