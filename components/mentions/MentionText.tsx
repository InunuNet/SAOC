// =============================================================
// components/mentions/MentionText.tsx
// Async Server Components: resolve the site's mention table (cached per request) and render the
// data-injected views. Use these in pages; render the views in checks.
// =============================================================

import type { PortableTextComponents } from '@portabletext/react';
import type { ComponentProps } from 'react';

import { getMentionEntities } from '@/lib/data/mention-entities';
import type { Site } from '@/lib/site-hosts';

import { MentionPortableTextView, MentionTextView } from './MentionTextView';

export async function MentionText({
  children,
  own,
  selfId,
}: {
  children: string;
  own: Site;
  selfId?: string | null;
}) {
  const entities = await getMentionEntities(own);
  return <MentionTextView text={children} entities={entities} own={own} selfId={selfId} />;
}

export async function MentionPortableText({
  value,
  own,
  selfId,
  components,
}: {
  value: ComponentProps<typeof MentionPortableTextView>['value'];
  own: Site;
  selfId?: string | null;
  components?: PortableTextComponents;
}) {
  const entities = await getMentionEntities(own);
  return (
    <MentionPortableTextView value={value} entities={entities} own={own} selfId={selfId} components={components} />
  );
}
