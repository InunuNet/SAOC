import type { Metadata } from 'next';

import { AsideCard, AsideProse } from '@/components/ui/AsideCard';
import { DocumentLayout } from '@/components/ui/DocumentLayout';
import { RouteHero } from '@/components/ui/RouteHero';
import { Breadcrumb } from '@/components/chrome/Breadcrumb';
import { ContactForm } from '@/components/contact';
import { sanityFetch } from '@/sanity/lib/fetch';
import { contactPageQuery } from '@/sanity/queries';
import { withholdPlaceholderProse } from '@/lib/data/show-pages';
import { buildPageMetadata } from '@/lib/seo';
import { nosUrl } from '@/lib/site-hosts';
import { SiteLink } from '@/components/ui/SiteLink';

// F1 cms-loop: bound CDN staleness to 60s (no programmatic purge API exists for
// Firebase App Hosting — see docs/f1-cdn-purge-api-findings.md) so a Sanity publish
// propagates within F6's 120s round-trip window. See contracts/cms-loop-f1-cdn-purge.yaml.
export const revalidate = 60;

const LEDE =
  'Questions about societies, shows, judging, or membership? Reach the right person, or send us a message.';

export const metadata: Metadata = buildPageMetadata({
  title: 'Contact SAOC',
  description: LEDE,
  lede: LEDE,
  path: '/contact',
});

interface DirectContact {
  name: string | null;
  role: string | null;
  email: string | null;
}

interface ContactPageData {
  title: string | null;
  directContacts: DirectContact[] | null;
}

// Role labels the Council's Drive does not source: withheld from the public build only. Brad
// confirmed the Secretariat / info@saoc.co.za entry on 25 Nov 2026, so no preview marker.
const UNSOURCED_LABEL = /SAOC Secretariat|General enquiries/;

// Static fallback when Sanity returns null — SAOC secretariat.
const FALLBACK_CONTACTS: DirectContact[] = [
  { name: 'SAOC Secretariat', role: 'General enquiries', email: 'info@saoc.co.za' },
];

export default async function ContactPage() {
  // The National Orchid Show venue block moved to /national-show/contact (Brad, 25 Nov 2026).
  const data = await sanityFetch<ContactPageData>({
    query: contactPageQuery,
    tags: ['contact', 'sanity'],
  });

  // F19 (vote 1C): only the mailbox is sourced (Spec V3). The "SAOC Secretariat" and "General
  // enquiries" labels are not in the Council's Drive, whether they come from the CMS or the
  // fallback, so the public build shows the address alone. Brad confirmed info@saoc.co.za on 25 Nov 2026, so
  // the beta preview no longer prints a "Not confirmed" marker under it.
  const withhold = withholdPlaceholderProse();
  const contacts: DirectContact[] =
    data?.directContacts && data.directContacts.length > 0 ? data.directContacts : FALLBACK_CONTACTS;
  const isLabelUnsourced = (text: string | null) => text !== null && UNSOURCED_LABEL.test(text);

  return (
    <>
      <RouteHero
        exempt
        route="/contact"
        eyebrow="Get in touch"
        heading={data?.title ?? 'Contact SAOC'}
        lede={LEDE}
      />
      <Breadcrumb items={[{ label: 'Contact' }]} />
      <DocumentLayout
        asideFirst
        aside={
          <AsideCard heading="Direct contacts">
            <AsideProse>
              {contacts.map((c, i) => {
                const role = withhold && isLabelUnsourced(c.role) ? null : c.role;
                const name = withhold && isLabelUnsourced(c.name) ? null : c.name;
                return (
                  <div key={i} className="flex flex-col items-start gap-1">
                    {role ? <p className="font-mono text-[11px] tracking-[0.16em] text-muted">{role}</p> : null}
                    {name ? <p className="font-serif font-medium text-[17px] text-ink">{name}</p> : null}
                    {c.email ? <a href={`mailto:${c.email}`}>{c.email}</a> : null}
                  </div>
                );
              })}
              <p>
                Visiting the show?{' '}
                <SiteLink own="saoc" href={nosUrl('/')}>
                  See the National Orchid Show
                </SiteLink>{' '}
                for travel, hours and admission.
              </p>
            </AsideProse>
          </AsideCard>
        }
      >
        <h2 className="font-serif font-normal text-[22px] text-ink">Send a message</h2>
        <div className="mt-6">
          <ContactForm />
        </div>
      </DocumentLayout>
    </>
  );
}
