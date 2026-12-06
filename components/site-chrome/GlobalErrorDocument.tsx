'use client';

import type { ComponentType, ReactNode } from 'react';

import { PublicErrorView, type PublicErrorProps } from '@/components/site-chrome/PublicErrorView';
import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';
import { useBrowserErrorSite } from '@/lib/public-error-site';

interface GlobalErrorDocumentProps extends PublicErrorProps {
  /** The `.nos-theme` scope (with the NOS stylesheets), wrapped around the page on a NOS host. */
  NosScope?: ComponentType<{ children: ReactNode }>;
  /** Overrides the host reading; the default reads the browser host. */
  site?: 'saoc' | 'nos';
}

// The document app/global-error.tsx renders when the root layout itself failed: its own
// <html>/<body>, no layout. The site comes from the browser host (the shared host table), so a NOS
// host gets the NOS look; the first render is the brand-neutral fallback, matching the server, then it settles.
export function GlobalErrorDocument({ NosScope, site, error, reset }: GlobalErrorDocumentProps) {
  const detected = useBrowserErrorSite();
  const resolved = site ?? detected;
  // Until the host is read, PublicErrorView renders its neutral fallback (heading, lede, home link).
  const page = <PublicErrorView site={resolved ?? 'auto'} digest={error.digest} reset={reset} />;
  return (
    <html lang="en">
      <body>
        {/* React 19 hoists a <title> into the document head. */}
        <title>{PUBLIC_ERROR_COPY.pageTitle}</title>
        <main>{resolved === 'nos' && NosScope ? <NosScope>{page}</NosScope> : page}</main>
      </body>
    </html>
  );
}
