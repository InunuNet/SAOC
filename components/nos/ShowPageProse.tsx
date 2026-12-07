// =============================================================
// NOS — components/nos/ShowPageProse.tsx
// Server Component. THE ONLY renderer of a showPage section's GatedProse value.
//
// See .agent/memory/project/specs/national-show-ia-alignment/goldens/m1/provenance-gate.golden.md
// and page-contract.golden.md.
//
// The notice and the copy are emitted in one JSX expression — there is no prop that
// suppresses the notice, and no code path through this component that reaches the body
// blocks without having rendered the notice first. `ShowPageProseProps` has exactly one
// key on purpose (assertion G7): a second prop is how a "just this once, skip the
// notice" escape hatch would sneak in.
//
// Visual treatment (colour, weight, position of the notice) is a design question for
// saoc-nos-design-cc — see codi-handover.golden.md. This component only guarantees DOM
// order: the notice text precedes the body text in the rendered markup (assertion G6).
// =============================================================

import type { PortableTextComponents } from '@portabletext/react';
import type { ReactNode } from 'react';

import type { ShowPageSection } from '@/lib/data/show-pages';

import { MentionPortableText } from '@/components/mentions/MentionText';
import { unwrapGatedProse } from './gated-prose-internal';

export interface ShowPageProseProps {
  section: ShowPageSection;
}

// F17 (national-show-ia-alignment, M4) — R11's disclosure: a chip, then exactly one
// sentence, then a dashed 2px rail down the FULL HEIGHT of the block it governs. See
// .agent/memory/project/specs/national-show-ia-alignment/goldens/m4/r11-disclosure.golden.md.
//
// The rail is a `border-left` on THIS component's own outer element — the same box that
// wraps the heading and body — so its rendered height is mechanically the governed
// block's height (N13) with no separate measurement to keep in sync. Colour comes from
// `notice.tone` ('warning' | 'muted'), NEVER `--status-error-*` (N14): the two Tailwind
// arbitrary-value classes below resolve to `--status-warning`/`--status-muted`, which
// `.nos-on-dark` flips per ground — never a literal hex, never `red-*`.
export function ShowPageProse({ section }: ShowPageProseProps) {
  const { blocks, notice } = unwrapGatedProse(section.body);

  return (
    <div
      className={notice ? 'nos-show-page-prose nos-surface' : 'nos-show-page-prose'}
      data-section-key={section.sectionKey}
      data-nos-content-gap={notice?.gap ? 'true' : undefined}
    >
      {notice ? (
        <p className="nos-show-page-notice mb-4 flex flex-wrap items-baseline gap-2" role="note">
          <span
            className={`inline-block rounded-[length:var(--radius-1)] border px-2 py-0.5 font-sans text-[12px] font-semibold uppercase tracking-[0.14em] ${
              notice.tone === 'warning'
                ? 'text-[var(--status-warning)]'
                : 'text-[var(--status-muted)]'
            }`}
            style={{ borderColor: 'currentColor' }}
          >
            {notice.label}
          </span>
          <span className="font-sans text-[length:var(--fs-body,1rem)] leading-[1.55] not-italic text-ink/80">
            {notice.text}
          </span>
        </p>
      ) : null}
      {section.heading ? <h2>{section.heading}</h2> : null}
      <MentionPortableText own="nos" value={blocks} />
    </div>
  );
}

// F18 (launch-weekend): the long-form template (components/nos/LongFormPage.tsx) lays a section's
// paragraphs out itself, so it needs the heading and the inline content of each paragraph. Same
// gate, same file: a section that carries a notice returns null and keeps ShowPageProse's
// disclosure, and so does any section that is not plain paragraphs (a list, a heading, a quote),
// which the template cannot split without losing structure.
const INLINE_PARAGRAPH: PortableTextComponents = {
  block: { normal: ({ children }) => <>{children}</> },
};

export interface ShowPageProseParts {
  heading: string | null;
  paragraphs: ReactNode[];
}

export function showPageProseParts(section: ShowPageSection): ShowPageProseParts | null {
  const { blocks, notice } = unwrapGatedProse(section.body);
  if (notice || blocks.length === 0) return null;
  const plain = blocks.every(
    (block) =>
      block._type === 'block' && (block.style ?? 'normal') === 'normal' && !('listItem' in block)
  );
  if (!plain) return null;
  return {
    heading: section.heading,
    paragraphs: blocks.map((block) => (
      <MentionPortableText own="nos" key={block._key} value={[block]} components={INLINE_PARAGRAPH} />
    )),
  };
}
