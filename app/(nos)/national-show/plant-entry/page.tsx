import type { Metadata } from 'next';
import Link from 'next/link';

import type { NavLeaf } from '@/components/chrome/nav-config';
import { Button } from '@/components/nos/Button';
import { NOS_NAV } from '@/components/nos-chrome/nos-nav';
import { heroFactsFromShow, NosHero } from '@/components/nos/NosHero';
import { NosShowIndex } from '@/components/nos/NosShowIndex';
import { DocumentLayout } from '@/components/ui/DocumentLayout';
import { loadShowFacts } from '@/lib/data/show-facts';
import { NOS_CONTACT_PATH, nosPath } from '@/lib/nos-paths';
import {
  PLANT_ENTRY_TERMS,
  PLANT_ENTRY_TERMS_HEADING,
} from '@/lib/plant-entry-copy';
import { buildPageMetadata } from '@/lib/seo';
import { nosOgImage } from '@/app/(nos)/national-show/og-image';
import { SaocText } from '@/components/nos/SaocText';

// Bound CDN staleness to 60s, matching every other CMS-backed route on the site.
export const revalidate = 60;

// EX-G1 (NOS Design, comms.md): the exhibitor entry guide is Lee-Ann's FAQ section 4 (Orchid displays,
// judging and awards), published as she wrote it, typos included (docs/rules/no-invention.md): the
// answer to FAQ 26 is the standfirst and FAQ 25, 27, 28 and 30 follow as four questions in her order.
// FAQ 29 (photography) lives on What to expect. Her own entry guide (schedule, classes, entry form)
// is her plant entry form document (4 Dec 2026): her grower-facing terms are shown here from the
// shared copy module lib/plant-entry-copy.ts (the form page renders the same constants), with the
// button to the form on its own page. The Sanity showExhibitorInfo and showExhibitorStep schemas
// stay in place. The card beside the text is the Vendors card; its links are nav labels only.
const PAGE_TITLE = 'Plant Entry';
const FACTS_LABELS = ['Dates', 'Venue'] as const;
const CARD_TITLE_ID = 'plant-entry-card-title';
// PENDING BRAD (B1): the card title. Interim value is the panel's existing hidden label.
const CARD_TITLE = 'More on Plant Entry';
const ENTRY_FORM_HEADING = 'Plant Entry Form';
const ENTRY_FORM_HREF = '/plant-entry/form';
const ENTRY_FORM_LABEL = 'Plant entry form';
const GATEWAY_IDS = ['programme', 'vendors', 'faq'] as const;
const CONTACT_LABEL = 'Contact';

const STANDFIRST = [
  'All South African Orchid Council members whose subscriptions are valid may enter orchids for judging. If you are unsure, please check with your society.',
];

const QUESTIONS = [
  {
    question: 'Will the orchids be judged?',
    paragraphs: [
      'Yes. Judging and awards form part of the National Orchid Show, recognising outstanding orchids.',
    ],
  },
  {
    question: 'Can orchid societies create their own displays?',
    paragraphs: [
      'All submitted orchids will be placed in the Show display. Regional Societies may also have their own displays by booking a stand. They will also be able to sell society plants on behalf of their members.',
    ],
  },
  {
    question: 'When can Display Exhibitors set up their displays?',
    paragraphs: [
      'The venue access period currently planned for the organisers is 21 September 2027 at 09:00 to 27 September 2027 at 16:00. The specific Display Exhibitor setup, judging, public opening and dismantling times are published in the programme and will also be sent via email.',
    ],
  },
  {
    question: 'Will prize-winning orchids be identified?',
    paragraphs: ['Yes, they will be identified and displayed prominently.'],
  },
];

function Arrow() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

export const metadata: Metadata = buildPageMetadata({
  title: PAGE_TITLE,
  image: nosOgImage(`${PAGE_TITLE} — National Orchid Show`),
  description: STANDFIRST[0],
  path: '/national-show/plant-entry',
});

function collectLeaves(node: unknown, into: Map<string, NavLeaf>): void {
  if (!node || typeof node !== 'object') return;
  // Narrowing an arbitrary nav node to a string-keyed record; the typeof checks below guard every read.
  const record = node as Record<string, unknown>;
  if (
    typeof record.id === 'string' &&
    typeof record.label === 'string' &&
    typeof record.href === 'string' &&
    !into.has(record.id)
  ) {
    into.set(record.id, { id: record.id, label: record.label, href: record.href });
  }
  for (const value of Object.values(record)) collectLeaves(value, into);
}

const GATEWAY: readonly NavLeaf[] = (() => {
  const leaves = new Map<string, NavLeaf>();
  collectLeaves(NOS_NAV, leaves);
  const linked = GATEWAY_IDS.map((id) => {
    const leaf = leaves.get(id);
    if (!leaf) throw new Error(`Exhibitors: the show nav has no leaf "${id}"`);
    return leaf;
  });
  return [...linked, { id: 'contact', label: CONTACT_LABEL, href: NOS_CONTACT_PATH }];
})();

export default async function ExhibitorEntryGuidePage() {
  const showFacts = await loadShowFacts();

  return (
    <>
      <NosHero
        route="/national-show/plant-entry"
        title={PAGE_TITLE}
        crumbLabel={PAGE_TITLE}
        facts={heroFactsFromShow(showFacts, FACTS_LABELS)}
        priority
      />

      <DocumentLayout
        aside={
          <nav
            data-plant-entry-card=""
            className="nos-sp-card"
            aria-labelledby={CARD_TITLE_ID}
          >
            <h2 id={CARD_TITLE_ID} className="nos-sp-card-title">
              {CARD_TITLE}
            </h2>
            <ul className="nos-sx-cats">
              {GATEWAY.map((leaf) => (
                <li key={leaf.id}>
                  <Link href={nosPath(leaf.href)}>{leaf.label}</Link>
                </li>
              ))}
            </ul>
            <Button<typeof Link>
              as={Link}
              href={ENTRY_FORM_HREF}
              className="nos-sp-card-cta"
              data-plant-entry-card-cta=""
            >
              {ENTRY_FORM_LABEL}
              <Arrow />
            </Button>
          </nav>
        }
      >
        {STANDFIRST.map((paragraph) => (
          <p key={paragraph} className="doc-standfirst nos-ex-standfirst">
            <SaocText>{paragraph}</SaocText>
          </p>
        ))}
        <div data-qa-list="" className="nos-ex-qa">
          {QUESTIONS.map((item) => (
            <section key={item.question} data-qa-item="">
              <h2 className="doc-h2 nos-ex-q">{item.question}</h2>
              {item.paragraphs.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </section>
          ))}
        </div>
        <section data-plant-entry-section="">
          <h2 className="doc-h2 mt-10!">{ENTRY_FORM_HEADING}</h2>
          <h3 className="doc-h3">{PLANT_ENTRY_TERMS_HEADING}</h3>
          <ol className="list-decimal space-y-2 pl-5">
            {PLANT_ENTRY_TERMS.map((term) => (
              <li key={term.number} className="space-y-2">
                <p>{term.text}</p>
                {term.paragraphs?.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
                {term.bullets ? (
                  <ul className="list-disc pl-5 space-y-2">
                    {term.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
                  </ul>
                ) : null}
                {term.closing?.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
              </li>
            ))}
          </ol>
          <div className="mt-6">
            <Button<typeof Link>
              as={Link}
              href={ENTRY_FORM_HREF}
              className="nos-sp-card-cta"
              data-plant-entry-form=""
            >
              {ENTRY_FORM_LABEL}
              <Arrow />
            </Button>
          </div>
        </section>
      </DocumentLayout>
      <NosShowIndex current="/national-show/plant-entry" />
    </>
  );
}
