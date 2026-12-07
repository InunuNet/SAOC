import type { Metadata } from 'next';
import Link from 'next/link';

import { AnalyticsMarker } from '@/components/analytics/AnalyticsMarker';
import { Button } from '@/components/nos/Button';
import { NOS_ERROR_ACTION_CLASS, PublicErrorHero } from '@/components/site-chrome/PublicErrorHero';
import { PUBLIC_NOT_FOUND_COPY } from '@/lib/public-error-copy';

// R63: the not-found for every NOS route, rendered inside the NOS chrome and `.nos-theme`. It is
// PublicErrorHero, the layout the NOS 500 uses too: the NosHero typographic variant (on the
// lilac-muted band, the h1 in the serif at weight 300, no image; NOS Design G6) with the "Error 404"
// line under the lede, where the 500 shows its code. Copy is the SAOC 404 copy minus its second sentence (lib/public-error-copy.ts). Link
// labels are the nav-config labels, in the hero's R67 order: Tickets (primary), National Show, Plan
// your visit.
export const metadata: Metadata = {
  title: 'Page not found',
  description: PUBLIC_NOT_FOUND_COPY.nosLede,
  alternates: { canonical: null },
  robots: { index: false, follow: false },
};

export function NosPageNotFound() {
  return (
    <>
      <AnalyticsMarker kind="not-found" />
      <PublicErrorHero
        site="nos"
        heading={PUBLIC_NOT_FOUND_COPY.heading}
        lede={PUBLIC_NOT_FOUND_COPY.nosLede}
        status={PUBLIC_NOT_FOUND_COPY.statusCode}
        actions={
          <>
            <Button as={Link} href="/tickets" variant="primary" className={NOS_ERROR_ACTION_CLASS}>
              Tickets
            </Button>
            <Button as={Link} href="/" variant="ghost" className={NOS_ERROR_ACTION_CLASS}>
              National Orchid Show
            </Button>
            <Button
              as={Link}
              href="/plan-your-visit"
              variant="ghost"
              className={NOS_ERROR_ACTION_CLASS}
            >
              Plan your visit
            </Button>
          </>
        }
      />
    </>
  );
}

export default function NationalShowNotFound() {
  return <NosPageNotFound />;
}
