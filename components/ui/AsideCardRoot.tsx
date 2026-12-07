'use client';

// =============================================================
// SAOC + NOS — components/ui/AsideCardRoot.tsx
// Client Component — the <aside> of every AsideCard. It only measures: data-aside-fits is "true"
// when the card's height fits the viewport under its sticky offset, and on an index card
// data-aside-overflow is "true" when its [data-doc-index] list scrolls. Both start "false" on the
// server, so without JavaScript a card is static and fully visible (sticky is an enhancement, never
// a clip). globals.css (`.aside-card`) does the rest. See docs/aside-card.md.
// =============================================================

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

const ASIDE_BOTTOM_AIR_PX = 24;
const ASIDE_TOP_FALLBACK_PX = 112;
const ASIDE_TOP_VAR = '--doc-aside-top';
const INDEX_LIST_SELECTOR = '[data-doc-index]';
const SCROLL_SLACK_PX = 1;

type DataAttrs = { [dataAttr: `data-${string}`]: string | undefined };

export interface AsideCardRootProps extends DataAttrs {
  className: string;
  'aria-labelledby': string;
  /** 'index' cards also report whether their list scrolls. */
  kind: 'content' | 'index';
  children: ReactNode;
}

export function AsideCardRoot({ kind, children, ...attrs }: AsideCardRootProps) {
  const root = useRef<HTMLElement>(null);
  const [fits, setFits] = useState(false);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    const list = kind === 'index' ? el.querySelector<HTMLElement>(INDEX_LIST_SELECTOR) : null;
    const measure = () => {
      const top =
        parseFloat(getComputedStyle(el).getPropertyValue(ASIDE_TOP_VAR)) || ASIDE_TOP_FALLBACK_PX;
      setFits(el.getBoundingClientRect().height <= window.innerHeight - top - ASIDE_BOTTOM_AIR_PX);
      if (list) setOverflow(list.scrollHeight > list.clientHeight + SCROLL_SLACK_PX);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (list) observer.observe(list);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [kind]);

  return (
    <aside
      ref={root}
      data-aside-card=""
      data-doc-aside=""
      data-doc-aside-kind={kind}
      data-aside-fits={fits ? 'true' : 'false'}
      data-aside-overflow={overflow ? 'true' : 'false'}
      {...attrs}
    >
      {children}
    </aside>
  );
}
