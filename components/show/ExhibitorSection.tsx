// =============================================================
// SAOC — components/show/ExhibitorSection.tsx
// Server Component — one reference section of the exhibitor guide: heading, portable-text
// body, and the marker saying how far from settled SAOC policy it is.
//
// Renders nothing when there is no body, so a half-filled Sanity document produces a
// shorter page rather than an empty heading with a marker under it.
// =============================================================

import type { ReactNode } from 'react';

import { MentionPortableText } from '@/components/mentions/MentionText';

import type { ExhibitorSection as ExhibitorSectionData, ExhibitorStatus } from '@/types';

import { ExhibitorStatusBadge } from './ExhibitorStatusBadge';

export interface ExhibitorSectionProps {
  section?: ExhibitorSectionData | null;
  status?: ExhibitorStatus | string | null;
  pendingLabel?: string | null;
  researchLabel?: string | null;
  questionLabel?: string | null;
  children?: ReactNode;
  id?: string;
  headingId?: string;
  /** Public build: the per-row marker is replaced by one page-level status line. */
  hideMarkers?: boolean;
}

export function ExhibitorSection({
  section,
  status,
  pendingLabel,
  researchLabel,
  questionLabel,
  children,
  id,
  headingId,
  hideMarkers = false,
}: ExhibitorSectionProps) {
  const body = section?.body ?? [];
  if (!section?.heading && body.length === 0) return null;

  return (
    <section id={id} className="nos-surface">
      {section?.heading ? (
        <h3
          id={headingId}
          className="nos-opsz-32 scroll-mt-[62px] font-serif font-normal text-[24px] text-ink md:scroll-mt-[74px]"
        >
          {section.heading}
        </h3>
      ) : null}

      {hideMarkers ? null : (
        <ExhibitorStatusBadge
          status={status}
          pendingLabel={pendingLabel}
          researchLabel={researchLabel}
          questionLabel={questionLabel}
        />
      )}

      {body.length > 0 ? (
        <div className="mt-3 max-w-3xl space-y-4 font-sans text-[16px] leading-[1.55] text-ink/80">
          <MentionPortableText own="nos" value={body} />
        </div>
      ) : null}

      {children}
    </section>
  );
}
