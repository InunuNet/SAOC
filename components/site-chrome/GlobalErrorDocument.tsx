'use client';

import { PublicErrorView, type PublicErrorProps } from '@/components/site-chrome/PublicErrorView';
import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';

// The document app/global-error.tsx renders when the root layout itself failed: its own
// <html>/<body>, no layout, always the SAOC look (the NOS stylesheets are not loaded here).
export function GlobalErrorDocument(props: PublicErrorProps) {
  return (
    <html lang="en">
      <body>
        {/* React 19 hoists a <title> into the document head. */}
        <title>{PUBLIC_ERROR_COPY.pageTitle}</title>
        <main>
          <PublicErrorView site="saoc" {...props} />
        </main>
      </body>
    </html>
  );
}
