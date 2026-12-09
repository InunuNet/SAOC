import type { Metadata } from 'next';

import { NosHero } from '@/components/nos/NosHero';
import { NosSection } from '@/components/nos/NosSection';
import { VendorTermsFieldset } from '@/components/vendors/VendorTermsFieldset';
import { buildPageMetadata } from '@/lib/seo';
import { nosOgImage } from '@/app/(nos)/national-show/og-image';

// Static and noIndex: the Terms and Conditions the registration form links to in a new tab, so a
// vendor can read them without losing their place in the form. Not public content to rank.
export const metadata: Metadata = buildPageMetadata({
  title: 'Terms and Conditions',
  image: nosOgImage('Terms and Conditions — National Orchid Show'),
  description: 'Vendor Terms and Conditions for the 2027 SAOC National Orchid Show.',
  path: '/national-show/vendors/terms',
  noIndex: true,
});

export default function VendorTermsPage() {
  return (
    <>
      <NosHero
        route="/national-show/vendors/terms"
        title="Terms and Conditions"
        crumbLabel="Terms and Conditions"
        priority
      />

      <NosSection>
        <div className="max-w-2xl">
          <VendorTermsFieldset />
        </div>
      </NosSection>
    </>
  );
}
