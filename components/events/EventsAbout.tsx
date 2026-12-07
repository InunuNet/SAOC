import type { PortableTextBlock } from '@portabletext/react';
import Link from 'next/link';

import { MentionPortableText } from '@/components/mentions/MentionText';
import { PlaceholderMarker } from '@/components/ui/PlaceholderMarker';
import { portableLinkMarks } from '@/components/ui/SiteLink';

// A link in the Studio-edited intro that leaves the SAOC site opens in a new tab.
const INTRO_COMPONENTS = { marks: portableLinkMarks('saoc') };

/**
 * COPY GAP (EV-3): the calendar-subscribe button has no approved label, so it does not render.
 * Set this to the approved wording to ship it. See docs/events-redesign.md.
 */
export const EVENTS_CALENDAR_SUBSCRIBE_LABEL: string | null = null;

const OUTLINE_BUTTON =
  'inline-flex min-h-11 items-center justify-center rounded-[2px] border border-primary px-[22px] py-[12px] font-sans text-[14px] font-medium text-primary transition-colors duration-150 hover:bg-primary hover:text-ivory focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[3px] focus-visible:outline-primary';

export interface EventsAboutProps {
  intro?: PortableTextBlock[] | null;
  /** The one note above the list, set while invented events are listed on the beta preview. */
  placeholderNote?: string | null;
}

export function EventsAbout({ intro, placeholderNote = null }: EventsAboutProps) {
  const hasIntro = Boolean(intro && intro.length > 0);

  return (
    <section data-events-about className="saoc-container pb-10 pt-16">
      {hasIntro ? (
        <div className="mb-8 max-w-[62ch] space-y-4 font-sans text-[16px] leading-[1.6] text-ink/85">
          <MentionPortableText value={intro ?? []} own="saoc" components={INTRO_COMPONENTS} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-start gap-x-8 gap-y-4">
        {placeholderNote ? <PlaceholderMarker label={placeholderNote} /> : null}
        <div className="flex flex-wrap items-center gap-3">
          <Link href="/societies" className={OUTLINE_BUTTON}>
            Find your society
          </Link>
          {EVENTS_CALENDAR_SUBSCRIBE_LABEL !== null ? (
            <a href="/api/events.ics" className={OUTLINE_BUTTON}>
              {EVENTS_CALENDAR_SUBSCRIBE_LABEL}
            </a>
          ) : null}
        </div>
      </div>
    </section>
  );
}
