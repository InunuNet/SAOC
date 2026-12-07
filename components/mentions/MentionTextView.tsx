// =============================================================
// components/mentions/MentionTextView.tsx
// Server Component, synchronous and data-injected: renders copy with every entity mention linked.
// MentionText.tsx wraps it with the Sanity-backed entity table; checks render this file directly.
// Each mention is a SiteLink, so an external or cross-site href opens in a new tab with the repo's
// screen-reader cue (lib/link-target.ts). Styling is the existing `.inline-link` token class.
// =============================================================

import { PortableText, type PortableTextComponents } from '@portabletext/react';
import type { ComponentProps } from 'react';

import { SiteLink, portableLinkMarks } from '@/components/ui/SiteLink';
import { MENTION_MARK, linkMentionsInBlocks, splitMentions, type MentionEntity } from '@/lib/mentions';
import type { Site } from '@/lib/site-hosts';

export const MENTION_LINK_CLASS = 'inline-link';

interface MentionViewProps {
  entities: readonly MentionEntity[];
  /** The site this page is rendered for. */
  own: Site;
  /** On an entity's own page, that entity's id: its mentions stay plain. */
  selfId?: string | null;
}

export function MentionTextView({ text, entities, own, selfId }: MentionViewProps & { text: string }) {
  return (
    <>
      {splitMentions(text, entities, { selfId }).map((segment, index) =>
        segment.href !== null ? (
          <SiteLink
            key={index}
            href={segment.href}
            own={own}
            className={MENTION_LINK_CLASS}
            data-mention={segment.entityId ?? undefined}
          >
            {segment.text}
          </SiteLink>
        ) : (
          segment.text
        ),
      )}
    </>
  );
}

type PortableTextValue = ComponentProps<typeof PortableText>['value'];

interface MentionMarkValue {
  href?: string;
  entity?: string;
}

export function MentionPortableTextView({
  value,
  entities,
  own,
  selfId,
  components,
}: MentionViewProps & { value: PortableTextValue; components?: PortableTextComponents }) {
  const blocks = Array.isArray(value) ? linkMentionsInBlocks(value, entities, { selfId }) : value;
  const mentionMarks: NonNullable<PortableTextComponents['marks']> = {
    [MENTION_MARK]: ({ value: mark, children }) => {
      const { href, entity } = (mark ?? {}) as MentionMarkValue; // the markDef linkMentionsInBlocks wrote
      if (!href) return <>{children}</>;
      return (
        <SiteLink href={href} own={own} className={MENTION_LINK_CLASS} data-mention={entity}>
          {children}
        </SiteLink>
      );
    },
  };
  const merged: PortableTextComponents = {
    ...components,
    marks: { ...portableLinkMarks(own), ...components?.marks, ...mentionMarks },
  };
  return <PortableText value={blocks} components={merged} />;
}
