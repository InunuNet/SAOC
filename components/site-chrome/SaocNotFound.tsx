// =============================================================
// components/site-chrome/SaocNotFound.tsx
// The SAOC 404 section and its metadata, in a module of their own so (marketing)/not-found.tsx can
// import them without importing app/not-found.tsx (F1e). The section is a RouteHero with a photograph
// (Brad, 28 Dec 2026: every page has a hero image); the SAOC 500 stays PublicErrorHero, which must not
// depend on the hero modules.
// =============================================================

import type { Metadata } from 'next';
import Link from 'next/link';

import { AnalyticsMarker } from '@/components/analytics/AnalyticsMarker';
import { RouteHero } from '@/components/ui/RouteHero';
import { PUBLIC_ERROR_COPY, PUBLIC_NOT_FOUND_COPY } from '@/lib/public-error-copy';

export const saocNotFoundMetadata: Metadata = {
  title: 'Page not found',
  description: PUBLIC_NOT_FOUND_COPY.saocLede,
  alternates: { canonical: null },
  robots: { index: false, follow: false },
};

// The 404's buttons sit on the hero photograph, so they take the on-dark pair every photographic SAOC hero
// uses (the /events/submit call to action): brass fill, and an ivory outline.
const ACTION_BASE =
  'inline-flex min-h-11 items-center justify-center font-sans text-[14px] font-medium px-6 py-3 transition-colors duration-150 outline-ivory focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ivory focus-visible:outline-offset-[3px]';
const PRIMARY_ACTION_CLASS = `${ACTION_BASE} bg-accent text-ink hover:bg-accent-soft`;
const SECONDARY_ACTION_CLASS = `${ACTION_BASE} border border-ivory text-ivory hover:bg-ivory hover:text-primary`;

export function NotFoundSection() {
  return (
    <>
      <AnalyticsMarker kind="not-found" />
      <div data-public-error={PUBLIC_NOT_FOUND_COPY.statusCode}>
        <RouteHero
          route="/404"
          heading={PUBLIC_NOT_FOUND_COPY.heading}
          lede={PUBLIC_NOT_FOUND_COPY.saocLede}
          actions={
            <>
              <p
                data-public-error-code
                data-public-error-status={PUBLIC_NOT_FOUND_COPY.statusCode}
                className="mt-4 font-sans text-[16px] leading-[1.55] font-medium tabular-nums text-ivory"
              >
                {`${PUBLIC_ERROR_COPY.codeLabel} ${PUBLIC_NOT_FOUND_COPY.statusCode}`}
              </p>
              <div className="mt-10 flex flex-wrap gap-4">
                <Link href="/" className={PRIMARY_ACTION_CLASS}>
                  Go home
                </Link>
                <Link href="/societies" className={SECONDARY_ACTION_CLASS}>
                  Find a society
                </Link>
              </div>
            </>
          }
        />
      </div>
    </>
  );
}
