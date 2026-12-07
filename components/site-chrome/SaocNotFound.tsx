// =============================================================
// components/site-chrome/SaocNotFound.tsx
// The SAOC 404 section and its metadata, in a module of their own so (marketing)/not-found.tsx can
// import them without importing app/not-found.tsx (F1e). The section is PublicErrorHero, the layout
// the SAOC 500 uses too, so the two pages differ only in copy and actions.
// =============================================================

import type { Metadata } from 'next';
import Link from 'next/link';

import { AnalyticsMarker } from '@/components/analytics/AnalyticsMarker';
import {
  PublicErrorHero,
  SAOC_ERROR_PRIMARY_CLASS,
  SAOC_ERROR_SECONDARY_CLASS,
} from '@/components/site-chrome/PublicErrorHero';
import { PUBLIC_NOT_FOUND_COPY } from '@/lib/public-error-copy';

export const saocNotFoundMetadata: Metadata = {
  title: 'Page not found',
  description: PUBLIC_NOT_FOUND_COPY.saocLede,
  alternates: { canonical: null },
  robots: { index: false, follow: false },
};

export function NotFoundSection() {
  return (
    <>
      <AnalyticsMarker kind="not-found" />
      <PublicErrorHero
        site="saoc"
        heading={PUBLIC_NOT_FOUND_COPY.heading}
        lede={PUBLIC_NOT_FOUND_COPY.saocLede}
        status={PUBLIC_NOT_FOUND_COPY.statusCode}
        actions={
          <>
            <Link href="/" className={SAOC_ERROR_PRIMARY_CLASS}>
              Go home
            </Link>
            <Link href="/societies" className={SAOC_ERROR_SECONDARY_CLASS}>
              Find a society
            </Link>
          </>
        }
      />
    </>
  );
}
