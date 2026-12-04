import type { Metadata } from 'next';

import { heroFactsFromShow, NosHero } from '@/components/nos/NosHero';
import { NosSection } from '@/components/nos/NosSection';
import { PlantEntryForm } from '@/components/plant-entry/PlantEntryForm';
import { loadShowFacts } from '@/lib/data/show-facts';
import { isPlantEntryOpen } from '@/lib/plant-entry';
import { PLANT_ENTRY_TERMS_HEADING } from '@/lib/plant-entry-copy';
import { buildPageMetadata } from '@/lib/seo';
import { nosOgImage } from '@/app/(nos)/national-show/og-image';

// Bound CDN staleness to 60s: the closed state below is read from the clock at render time.
export const revalidate = 60;

// F3 (plant-entry-form): the form on its own page, as /vendors/apply is (Brad, 4 Dec 2026 13:27).
// The title is Brad's wording. The description is Lee-Ann's own line from her document (no
// other approved sentence exists), and there is no lede for the same reason.
const PAGE_TITLE = 'Plant entry form';
const FACTS_LABELS = ['Dates', 'Venue'] as const;

export const metadata: Metadata = buildPageMetadata({
  title: PAGE_TITLE,
  image: nosOgImage(`${PAGE_TITLE} — National Orchid Show`),
  description: PLANT_ENTRY_TERMS_HEADING,
  path: '/national-show/plant-entry/form',
});

export default async function PlantEntryFormPage() {
  const facts = await loadShowFacts();
  return (
    <>
      <NosHero
        route="/national-show/plant-entry/form"
        title={PAGE_TITLE}
        crumbLabel={PAGE_TITLE}
        facts={heroFactsFromShow(facts, FACTS_LABELS)}
        priority
      />

      <NosSection>
        <div className="max-w-4xl">
          <PlantEntryForm closed={!isPlantEntryOpen(new Date())} />
        </div>
      </NosSection>
    </>
  );
}
