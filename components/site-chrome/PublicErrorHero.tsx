// =============================================================
// components/site-chrome/PublicErrorHero.tsx
// The one layout of every public error page: the 404 and the 500, on SAOC and on the National Orchid
// Show. It is each site's typographic inner-page hero, so an error page is headed the way a page
// with no hero photograph already is on that site:
//   saoc  the PageHero type variant (components/ui/PageHero.tsx; /privacy, /terms, /media-kit):
//         solid pale brass (--accent-soft), its type and height, with the copy on the header's left axis (see below).
//   nos   the NosHero type variant (components/nos/NosHero.tsx, R29): solid lilac-muted, top-anchored
//         copy on the show axis.
// The order is the same on all four pages, inside one mid-tone band (SAOC --accent-soft, NOS
// --lilac-muted: neither the header's light ground nor the footer's dark one): h1, lede, the
// error-code line ("Error 404", "Error 500 (reference …)"), then the actions. No separate strip.
//
// The markup restates the two heroes' DOM contract (`[data-page-hero]`, `.nos-hero`) rather than
// importing them, and their own CSS styles it (app/globals.css, nos-theme.css): NosHero is an async
// Server Component, the 500 is a client error boundary, and an error page must not depend on the
// hero modules (photo maps, Hero Studio settings) whose failure it may be reporting. No hooks and no
// server-only imports, so the server not-founds and the client error view both render it.
// =============================================================

import type { ReactNode } from 'react';

import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';

export type ErrorSite = 'saoc' | 'nos';

// SAOC actions on the pale-brass band: the on-light pair (YearbookStrip), with the 44px target floor
// every SAOC button carries.
const SAOC_ACTION_BASE =
  'inline-flex min-h-11 items-center justify-center font-sans text-[14px] font-medium px-6 py-3 transition-colors duration-150 outline-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]';
export const SAOC_ERROR_PRIMARY_CLASS = `${SAOC_ACTION_BASE} border border-primary bg-primary text-ivory hover:bg-primary-800`;
export const SAOC_ERROR_SECONDARY_CLASS = `${SAOC_ACTION_BASE} border border-primary text-primary hover:bg-primary hover:text-ivory`;

// NOS actions (components/nos/Button, variants primary and ghost): below 480px each one takes
// the full width, 48px tall; the Button's own 50px floor stays above that.
export const NOS_ERROR_ACTION_CLASS = 'w-full max-[479px]:min-h-[48px]! min-[480px]:w-auto';

// NosHero LT-1: an inner h1 longer than this takes `.is-long`.
const NOS_LONG_TITLE_CHARS = 20;

interface PublicErrorHeroProps {
  site: ErrorSite;
  heading: string;
  lede: string;
  /** The page's buttons and links, in their order. */
  actions: ReactNode;
  /** The HTTP status shown in the code line: 404 or 500. */
  status: number;
  /** The 500's quotable digest, already checked against PUBLIC_ERROR_DIGEST_PATTERN. */
  reference?: string | null;
}

function ErrorCodeLine({
  status,
  reference,
  className,
}: {
  status: number;
  reference: string | null;
  className: string;
}) {
  return (
    <p data-public-error-code data-public-error-status={status} className={className}>
      <span className="whitespace-nowrap">{`${PUBLIC_ERROR_COPY.codeLabel} ${status}`}</span>
      {reference ? (
        <>
          {' ('}
          {PUBLIC_ERROR_COPY.referenceLabel}{' '}
          <span data-public-error-reference className="select-all break-all">
            {reference}
          </span>
          {')'}
        </>
      ) : null}
    </p>
  );
}

// The error line sits in the band, after the lede, at body size (16px) and the lede's colour family:
// ink on the SAOC band, royal on the NOS band (spacing there is the copy grid's own gap).
const SAOC_CODE_LINE_CLASS =
  'mt-4 font-sans text-[16px] leading-[1.55] font-medium tabular-nums text-ink';
const NOS_CODE_LINE_CLASS =
  'font-sans text-[length:var(--fs-base)] leading-[1.55] font-semibold tabular-nums text-primary';

// One vertical rhythm on both sites: the hero is content-tall, its copy top-anchored, with the NOS
// inner hero's padding-block, clamp(48px, 4vw, 72px) (nos-theme.css `.nos-hero-inner`), above and
// below. Below 1024px that is 48px, which is also PageHero's copy padding there. The heroes' own
// height floors (PageHero's 600/2048 of the width, NosHero's PG-1 clamp) and the NOS 32px phone
// padding are overridden (`!`, since those rules are unlayered), so the h1 sits the same distance
// under the header on every error page.
const ERROR_HERO_PAD = 'py-[clamp(48px,4vw,72px)]';
// The same value with `!`, written out whole so Tailwind's source scan generates it.
const ERROR_HERO_PAD_IMPORTANT = 'py-[clamp(48px,4vw,72px)]!';

export function PublicErrorHero({
  site,
  heading,
  lede,
  actions,
  status,
  reference = null,
}: PublicErrorHeroProps) {
  const codeLine = (
    <ErrorCodeLine
      status={status}
      reference={reference}
      className={site === 'nos' ? NOS_CODE_LINE_CLASS : SAOC_CODE_LINE_CLASS}
    />
  );

  if (site === 'nos') {
    return (
      <div data-public-error={status}>
        <section
          data-nos-hero="inner"
          data-nos-hero-variant="type"
          className={`nos-hero nos-hero-inner nos-hero-type min-h-0! bg-[var(--lilac-muted)]! ${ERROR_HERO_PAD_IMPORTANT}`}
        >
          <div className="nos-hero-copy py-0!">
            <h1
              className={
                heading.length > NOS_LONG_TITLE_CHARS
                  ? 'nos-hero-title is-long text-primary!'
                  : 'nos-hero-title text-primary!'
              }
            >
              {heading}
            </h1>
            <p
              data-nos-hero-lede=""
              data-nos-hero-text="lede"
              className="nos-hero-lede text-[var(--ink-700)]!"
            >
              {lede}
            </p>
            {codeLine}
            <div className="nos-hero-actions">{actions}</div>
          </div>
        </section>
      </div>
    );
  }

  // SAOC: the PageHero type variant's ground, type and height, with the copy on the header's left
  // axis (`.saoc-container`, F19) as PageHero itself sets it below 1024px. PageHero's 52% column clears
  // the bloom of a photograph; a typographic error hero has none, and the left axis keeps all four
  // error pages, SAOC and NOS, on the line their header logo starts on.
  return (
    <div data-public-error={status}>
      <section
        data-page-hero
        data-page-hero-variant="type"
        className="relative isolate flex min-h-0! items-start overflow-hidden bg-accent-soft"
      >
        {/* Not `data-page-hero-copy`: globals.css hangs PageHero's 52% column (and its 1440px zoom) on
            that attribute. The h1 and lede rules under `[data-page-hero]` still size the type. */}
        <div
          data-public-error-copy
          className={`saoc-container relative z-10 flex w-full flex-col items-start text-left ${ERROR_HERO_PAD}`}
        >
          <h1 className="max-w-3xl font-serif tracking-[-0.015em] font-light leading-[1.05] text-primary-800">
            {heading}
          </h1>
          <p
            data-page-hero-lede
            className="max-w-2xl font-sans leading-[1.55] text-ink text-pretty"
          >
            {lede}
          </p>
          {codeLine}
          <div className="mt-10 flex flex-wrap gap-4">{actions}</div>
        </div>
      </section>
    </div>
  );
}
