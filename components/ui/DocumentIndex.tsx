'use client';

// =============================================================
// SAOC — components/ui/DocumentIndex.tsx
// Client Component — the h2 index of a long document, rendered only by DocumentLayout.
// Plain in-page anchors; scroll-spy marks the section being read with aria-current="location".
// =============================================================

import { useEffect, useRef, useState } from 'react';

export interface DocumentIndexEntry {
  /** An h2 id in the document body. */
  id: string;
  /** The h2 text. */
  label: string;
  /** Optional ordinal shown before the label in its own span, so a theme can style it apart. */
  number?: string | number;
}

// An h2 counts as "being read" once it has scrolled above this line (the 97px header plus air), or
// above where a click on its row lands it (scroll-padding plus scroll-margin) plus the same air, so
// a clicked row is always the active one whatever offsets a theme sets.
const SPY_LINE_PX = 140;
const SPY_AIR_PX = 28;
// The fade at the foot of the scrolling list (globals.css), kept clear when the current row moves.
const INDEX_FADE_PX = 32;

function spyLine(heading: HTMLElement, scrollPadding: number): number {
  const landing = scrollPadding + (parseFloat(getComputedStyle(heading).scrollMarginTop) || 0);
  return Math.max(SPY_LINE_PX, landing + SPY_AIR_PX);
}

// Before any h2 reaches the line (page load), the first entry is the one being read.
function currentSection(entries: readonly DocumentIndexEntry[]): string | null {
  let current: string | null = entries[0]?.id ?? null;
  const scrollPadding = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  for (const entry of entries) {
    const heading = document.getElementById(entry.id);
    if (heading && heading.getBoundingClientRect().top <= spyLine(heading, scrollPadding)) {
      current = entry.id;
    }
  }
  return current;
}

export function DocumentIndex({ entries }: { entries: readonly DocumentIndexEntry[] }) {
  // Server render and first paint already mark the first row; the scroll-spy takes over on hydrate.
  const [active, setActive] = useState<string | null>(entries[0]?.id ?? null);
  const nav = useRef<HTMLElement>(null);

  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      setActive(currentSection(entries));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [entries]);

  // Keep the current entry inside the scrolling list (from 1024px the list scrolls under the card's
  // h2). It moves the list only, never the page, so scrollIntoView is not used.
  useEffect(() => {
    const list = nav.current;
    const link = list?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!list || !link || list.scrollHeight <= list.clientHeight) return;
    // offsetTop is measured from the positioned card, so take the list's own offset off it.
    const linkTop = link.offsetTop - list.offsetTop;
    if (linkTop < list.scrollTop) {
      list.scrollTop = linkTop;
    } else if (linkTop + link.offsetHeight > list.scrollTop + list.clientHeight - INDEX_FADE_PX) {
      list.scrollTop = linkTop + link.offsetHeight - list.clientHeight + INDEX_FADE_PX;
    }
  }, [active]);

  return (
    <nav ref={nav} data-doc-index aria-label="Sections">
      {entries.map((entry) => (
        <a
          key={entry.id}
          data-doc-index-link
          href={`#${entry.id}`}
          aria-current={active === entry.id ? 'location' : undefined}
        >
          {entry.number !== undefined ? <><span data-index-number>{entry.number}</span>{' '}</> : null}
          {entry.label}
        </a>
      ))}
    </nav>
  );
}
