'use client';

// =============================================================
// SAOC — components/chrome/SearchOverlay.tsx
// Global search overlay. Triggered by:
//   - Cmd+K (mac) / Ctrl+K (win/linux)
//   - "/" key when no input/textarea is focused
//   - Header search button (via `open` prop from parent)
// Closes on Esc, backdrop click, or close button.
// Live-searches listed societies via /api/societies/search and existing navigation pages locally.
// =============================================================

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import Link from 'next/link';
import { Search } from 'lucide-react';
import { crossSiteHref } from '@/lib/deploy-env';
import { ArrowIcon } from '@/components/ui/ArrowIcon';
import { SiteLink } from '@/components/ui/SiteLink';
import { matchPages } from '@/lib/search-pages';

interface SearchOverlayProps {
  open: boolean;
  onClose: () => void;
  showPastShows: boolean;
}

interface SocietyHit {
  name: string;
  slug: string;
  province: string | null;
  region: string | null;
}

interface SocietyResult {
  kind: 'society';
  item: SocietyHit;
  href: string;
}

const SEARCH_DEBOUNCE_MS = 150;
const LISTBOX_ID = 'search-overlay-listbox';
const NO_ACTIVE = -1;
const optionId = (index: number) => `search-overlay-option-${index}`;

// The active option (aria-selected) gets a bone fill plus the primary ring that rows show on Tab
// focus; bone alone is only 1.13:1 against parchment.
const IME_KEY_CODE = 229;
const OPTION_CLASS =
  'flex items-center justify-between px-3 py-2 rounded-sm scroll-my-2 aria-selected:bg-bone aria-selected:outline-2 aria-selected:outline-solid aria-selected:outline-primary aria-selected:outline-offset-[3px] text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]';

const SUGGESTIONS: ReadonlyArray<{ label: string; href: string; crossSite?: boolean }> = [
  { label: 'About SAOC', href: '/about' },
  { label: 'Find a society', href: '/societies' },
  { label: 'National Orchid Show', href: crossSiteHref('nos', '/'), crossSite: true },
  { label: 'Events calendar', href: '/events' },
  { label: 'Contact the council', href: '/contact' },
];

export function SearchOverlay({ open, onClose, showPastShows }: SearchOverlayProps) {
  const [q, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [prevOpen, setPrevOpen] = useState(open);
  const [activeIndex, setActiveIndex] = useState(NO_ACTIVE);

  // Reset the query when the overlay opens. Adjusted during render (rather
  // than in an effect) per https://react.dev/learn/you-might-not-need-an-effect
  // — avoids the extra commit a setState-in-effect would otherwise trigger.
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setQ('');
      setActiveIndex(NO_ACTIVE);
    }
  }

  // Focus the input when opened — a real external-system side effect (DOM
  // focus), so it stays in an effect; it does not call setState.
  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(t);
  }, [open]);

  // Global keyboard listener: Esc closes when open
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Lock body scroll while open
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  // Live search: listed societies only, from the server (never a hardcoded list).
  const [response, setResponse] = useState<{ term: string; hits: SocietyHit[] }>({
    term: '',
    hits: [],
  });
  useEffect(() => {
    const term = q.trim();
    if (term.length === 0) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetch(`/api/societies/search?q=${encodeURIComponent(term)}`, { signal: controller.signal })
        .then((res) => (res.ok ? res.json() : []))
        .then((data: SocietyHit[]) => {
          // New results shift option positions: clear the active row so Enter never opens a
          // different item from the one highlighted.
          // New results shift option positions: clear the active row so Enter never opens a
          // different item from the one highlighted.
          setActiveIndex(NO_ACTIVE);
          setResponse({ term, hits: Array.isArray(data) ? data : [] });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setActiveIndex(NO_ACTIVE);
          setResponse({ term, hits: [] });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [q]);

  const term = q.trim();
  const pageResults = matchPages(term, showPastShows);
  const societyResults: SocietyResult[] =
    term.length === 0 || response.term !== term
      ? []
      : response.hits.map((item) => ({ kind: 'society', item, href: `/societies/${item.slug}` }));

  const hasQuery = term.length > 0;
  const optionCount = hasQuery ? societyResults.length + pageResults.length : SUGGESTIONS.length;
  const activeOptionId =
    activeIndex >= 0 && activeIndex < optionCount ? optionId(activeIndex) : undefined;

  // Keep the active option visible inside the scrolling results panel.
  useEffect(() => {
    if (!open || !activeOptionId) return;
    document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeOptionId]);

  if (!open) return null;

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // Leave IME composition and browser/OS shortcuts (Alt/Ctrl/Meta + key) alone.
    if (e.nativeEvent.isComposing || e.keyCode === IME_KEY_CODE) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (optionCount === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (i + 1 >= optionCount ? 0 : i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => (i <= 0 ? optionCount - 1 : i - 1));
    } else if (e.key === 'Enter' && activeOptionId) {
      e.preventDefault();
      document.getElementById(activeOptionId)?.click();
    }
  };

  const totalResults = societyResults.length + pageResults.length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Search SAOC"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 backdrop-blur-[3px] pt-[10vh] px-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[680px] rounded-sm border border-rule bg-parchment shadow-float">
        {/* Input row */}
        <div className="flex items-center gap-3 border-b border-rule px-5 py-4">
          <Search size={20} strokeWidth={1.5} className="text-muted shrink-0" aria-hidden />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActiveIndex(NO_ACTIVE);
            }}
            onKeyDown={handleInputKeyDown}
            role="combobox"
            aria-expanded={optionCount > 0}
            aria-controls={LISTBOX_ID}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            placeholder="Search societies, shows, classes, awards..."
            className="flex-1 bg-transparent font-sans text-[16px] text-ink placeholder:text-muted outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]"
            aria-label="Search query"
          />
          <kbd className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-muted border border-rule rounded-sm px-1.5 py-0.5">
            Esc
          </kbd>
        </div>

        {/* Results */}
        <div
          id={LISTBOX_ID}
          role={optionCount > 0 ? 'listbox' : undefined}
          aria-label={optionCount > 0 ? 'Search results' : undefined}
          aria-live={optionCount > 0 ? undefined : 'polite'}
          aria-atomic="false"
          className="max-h-[60vh] overflow-y-auto px-5 py-4"
        >
          {!hasQuery && (
            <>
              <div
                aria-hidden
                className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-muted mb-3"
              >
                Try
              </div>
              <ul role="presentation" className="flex flex-col gap-1">
                {SUGGESTIONS.map((s, index) => {
                  return (
                    <li key={s.href} role="presentation">
                      <SiteLink own="saoc"
                        href={s.href}
                        id={optionId(index)}
                        role="option"
                        aria-selected={index === activeIndex}
                        onMouseMove={() => setActiveIndex(index)}
                        onClick={onClose}
                        data-variant="corner"
                        className={OPTION_CLASS}
                      >
                        <span data-corner-title>{s.label}</span>
                        <span aria-hidden className="text-muted">
                          <ArrowIcon variant="corner" />
                        </span>
                      </SiteLink>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {hasQuery && response.term === term && totalResults === 0 && (
            <div className="font-sans text-[14px] text-muted py-2">
              No matches for &ldquo;{q}&rdquo;. Try &ldquo;Cape&rdquo;, &ldquo;Durban&rdquo;, or
              &ldquo;judging&rdquo;.
            </div>
          )}

          {hasQuery && societyResults.length > 0 && (
            <section className="mb-4">
              <div
                aria-hidden
                className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-muted mb-2"
              >
                Societies
              </div>
              <ul role="presentation" className="flex flex-col gap-1">
                {societyResults.map((r, index) => (
                  <li key={`s-${r.item.slug}`} role="presentation">
                    <Link
                      href={r.href}
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === activeIndex}
                      onMouseMove={() => setActiveIndex(index)}
                      onClick={onClose}
                      data-variant="corner"
                      className={OPTION_CLASS}
                    >
                      <span>
                        <span data-corner-title className="block">{r.item.name}</span>
                        <span className="block font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
                          {[r.item.province, r.item.region].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      <span aria-hidden className="text-muted">
                        <ArrowIcon variant="corner" />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {hasQuery && pageResults.length > 0 && (
            <ul role="presentation" className="flex flex-col gap-1">
              {pageResults.map((page, pageIndex) => {
                const index = societyResults.length + pageIndex;
                return (
                  <li key={page.href} role="presentation">
                    <SiteLink own="saoc"
                      href={page.href}
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === activeIndex}
                      onMouseMove={() => setActiveIndex(index)}
                      onClick={onClose}
                      data-variant="corner"
                      className={OPTION_CLASS}
                    >
                      <span data-corner-title>{page.label}</span>
                      <span aria-hidden className="text-muted">
                        <ArrowIcon variant="corner" />
                      </span>
                    </SiteLink>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
