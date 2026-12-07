import Script from 'next/script';

import { GA_MEASUREMENT_ID } from '@/lib/analytics';

const GTAG_LOADER_SRC = `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`;

// The gtag.js loader only. Rendered by GoogleAnalytics on a live host, after the collect guard is
// installed; the config commands are queued by bootstrapGtag(). afterInteractive: the loader never
// blocks first paint or the door shell.
export function GoogleAnalyticsTag() {
  return <Script id="ga4-loader" src={GTAG_LOADER_SRC} strategy="afterInteractive" />;
}
