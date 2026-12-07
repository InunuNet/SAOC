import Script from 'next/script';

import { gtagInlineScript, gtagLoaderSrc } from '@/lib/analytics';

// The gtag loader and its config. Rendered only after GoogleAnalytics has passed the host and
// path gate; it holds no gate of its own.
export function GoogleAnalyticsTag() {
  return (
    <>
      <Script id="ga4-loader" src={gtagLoaderSrc()} strategy="afterInteractive" />
      <Script id="ga4-config" strategy="afterInteractive">
        {gtagInlineScript()}
      </Script>
    </>
  );
}
