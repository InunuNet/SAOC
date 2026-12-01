// =============================================================
// NOS — components/nos/NosHero.tsx
// Server Component. The NOS hero, in two kinds that share one DOM contract:
//
//   photo  the inner hero is the production layout (Brad, 30 Nov 2026: "I still prefer the before
//          page"): from 1024px the crumbs, h1, lede and facts sit top-anchored in the hero on the
//          NOS ink, which sets its height; a 2:1 photo frame is flush right at full hero height
//          (at most 62% of the width), its left edge faded into the ink, and the copy column sits
//          on the eased copy scrim (lib/interior-hero.ts). Below 1024px a 2:1 photo band leads and
//          the copy sits under it, so the whole flower shows at every width. The hub
//          (`titleSize="display"`) keeps its full-bleed photograph under the 6-stop ramp. Only
//          the rights-cleared production photographs may appear (components/nos/hero-photos.ts);
//          the 13-photo Ormerod set in branding/ is NOT rights-cleared (guardrail D5). No
//          duotone, filter, transform or vignette on the photograph itself.
//   type   (R29) a route with no crop: a typographic hero on solid #0B0A14, same min-height and
//          top-anchored copy, no image, svg or scrim.
//
// The route decides: `route` is looked up in the crop map (inner) or the photo map (hub); a
// route with no entry is typographic. Geometry and stack breakpoints live in nos-theme.css
// (`.nos-hero`). Selected by the F2/F3 checks:
//
//   section[data-nos-hero="hub" | "inner"][data-nos-hero-variant="photo" | "type"]
//     [data-nos-hero-media] > img            photo kind only
//     h1                                     exactly one (a loading.tsx fallback passes titleAs="p")
//     [data-nos-hero-lede]                   the lede / standfirst
//
// Directly after an inner hero comes the R27 group sub-nav (NosSubNav), except on the hub
// and on tickets, which have none.
// =============================================================

import Image from 'next/image';
import Link from 'next/link';
import type { CSSProperties, ReactNode } from 'react';

import {
  HeroCarouselNav,
  HeroCarouselRoot,
  HeroCarouselSlides,
} from '@/components/ui/hero-carousel';
import { HeroPicture } from '@/components/ui/HeroPicture';
import { StudioBottomScrim, StudioHeroMedia } from '@/components/ui/StudioHeroLayers';
import { heroSourceAspect } from '@/lib/data/saoc-hero-photos';
import type { ShowFact } from '@/lib/data/show-facts';
import { type HeroFact, normaliseHeroFacts } from '@/lib/hero-facts';
import heroSourceWidths from '@/lib/hero-source-widths.json';
import { heroSettingsFor, studioNosSlides, studioStyle } from '@/lib/hero-studio';
import { mirroredCopyScrimGradient } from '@/lib/interior-hero';

import { heroCropFor, heroPhotoFor } from './hero-photos';
import { NosSubNav } from './NosSubNav';
import { getVisibleNav } from '@/lib/data/past-shows-public';
import { subNavGroupFor } from './nos-subnav-groups';

// A full-bleed hero photograph with large variants (lib/hero-source-widths.json) is served from the quality-88 set,
// up to its native width (lib/image-loader.ts), so it is never stretched on a high-density screen.
const FULL_BLEED_QUALITY = 88;

// The inner photo hero (Brad, 30 Nov 2026: the production layout, zoomed out so the whole flower shows). Below
// 1024px the photograph is a full-width 2:1 band above the copy, so no text sits over it. From 1024px it fills a
// 2:1 frame flush right at the content-tall hero's height, never wider than INNER_FRAME_MAX_PX (Brad 18 Nov: never
// upscale) or 62% of the width (nos-structure.css, DS-1 (c) .ihero, zoomed out). The copy column sits on the eased copy
// scrim in the NOS ink (--black, rgb 11 10 20; lib/interior-hero.ts), clear over the frame's bloom side.
const INNER_BAND_ASPECT = 2;
const INNER_FRAME_MAX_PX = 1150;
const INNER_SCRIM = mirroredCopyScrimGradient('11 10 20', 'var(--hero-copy-end)');

/**
 * The `sizes` of the inner photograph. A cover image paints at the larger of the box width and box height x its
 * aspect: the band is 100vw wide and 50vw tall; from 1024 the frame is at most 1150px wide, and a 2:1 frame
 * narrowed by the 62% cap is height-driven to its 2:1 width, which is also at most 1150px at the hero's height.
 */
function innerPhotoSizes(src: string): string {
  const aspect = heroSourceAspect(src);
  const bandCover = aspect > INNER_BAND_ASPECT ? `max(100vw, calc(${100 / INNER_BAND_ASPECT}vw * ${aspect}))` : '100vw';
  return `(min-width: 1024px) ${INNER_FRAME_MAX_PX}px, ${bandCover}`;
}

// HB-3: the hub photo's painted width per band, from the box it fills with object-fit: cover on the
// 3:2 source. At 767px and below the media is a fixed-height band (height x aspect wide); from
// 1024px it fills the hero, up to its height ceiling; between, the 2/1 band is width-driven.
const HUB_PHONE_BAND_HEIGHT_PX = 300;
const HUB_DESKTOP_MAX_HEIGHT_PX = 820;
const HUB_SOURCE_ASPECT = 1.5;
const HUB_PHOTO_SIZES = `(max-width: 767px) max(100vw, ${Math.round(HUB_PHONE_BAND_HEIGHT_PX * HUB_SOURCE_ASPECT)}px), (min-width: 1024px) max(100vw, ${Math.round(HUB_DESKTOP_MAX_HEIGHT_PX * HUB_SOURCE_ASPECT)}px), 100vw`;

// The hub's slow pan (Brad, 27 Nov 2026: "Slow pan on the home pages only") is the SAOC home hero's drift,
// reused as is: globals.css `.home-hero-drift`, a linear 4% zoom about `--hero-pos` over the carousel interval
// plus 1400ms, held at its end, and off under prefers-reduced-motion. The interval is the SAOC home carousel's
// (components/home/Hero.tsx CAROUSEL_INTERVAL_MS; a client module, so its export cannot be read here). The
// origin is the Cattleya bloom, so the bloom stays put while the edges move out and the masked copy side stays
// dark. Inner heroes never drift (check-rendered.mjs motion, A7).
const HUB_DRIFT_INTERVAL_MS = 7000;
const HUB_DRIFT_ORIGIN = '55% 50%';

// LT-1: an inner h1 longer than this gets `.is-long`, a smaller clamp that holds it to one line in the 62% column.
const LONG_TITLE_CHARS = 20;

const FALLBACK_TITLE_STYLE: CSSProperties = {
  fontFamily: 'var(--serif)',
  fontOpticalSizing: 'none',
  textWrap: 'balance',
};

/** Routes whose hero carries no group sub-nav: the hub (it has the destinations list) and tickets. */
const NO_SUBNAV_ROUTES: ReadonlySet<string> = new Set(['/national-show', '/national-show/tickets']);

// buildShowFacts() fills an absent field with these strings. A hero fact is a real value or it is
// omitted: HeroFact has no "to be confirmed" shape (shared API, lib/hero-facts.ts).
const SHOW_FACT_FILLER: ReadonlySet<string> = new Set([
  'Dates to be confirmed',
  'Venue to be confirmed',
  'Host region to be confirmed',
]);

/**
 * The hero facts a page takes from the published show facts: only the named labels, in the order
 * named, with any filler value omitted. `normaliseHeroFacts` then drops the row below two facts.
 */
export function heroFactsFromShow(
  showFacts: readonly ShowFact[],
  labels: readonly string[],
): HeroFact[] {
  const facts: HeroFact[] = [];
  for (const label of labels) {
    const fact = showFacts.find((candidate) => candidate.label === label);
    if (fact && !SHOW_FACT_FILLER.has(fact.value)) {
      facts.push({ term: fact.label, value: fact.value });
    }
  }
  return facts;
}

const YEAR = /\b(\d{4})\b/;
const LEADING_WEEKDAY = /^[A-Za-z]+\s+/;

/**
 * The facts of one bookable event (SY-G1, WO-G1): its date without the weekday plus the show's year, its
 * hours as the ticket product states them, and the venue from the published show facts. A fact with no
 * value is left out, never filled; `normaliseHeroFacts` then drops the row below two facts.
 */
export function heroFactsForEvent(
  showFacts: readonly ShowFact[],
  product: { when: string; meta: string | null },
): HeroFact[] {
  const year = showFacts.find((fact) => fact.label === 'Dates')?.value.match(YEAR)?.[1];
  const day = product.when.replace(LEADING_WEEKDAY, '');
  const date = year && day ? `${day} ${year}` : null;
  const venue = heroFactsFromShow(showFacts, ['Venue']);
  return [
    ...(date ? [{ term: 'Date', value: date }] : []),
    ...(product.meta ? [{ term: 'Time', value: product.meta }] : []),
    ...venue,
  ];
}

export interface NosHeroProps {
  /** The pathname this hero heads, e.g. `/national-show/symposium` or `/national-show/archive/2024`. */
  route: string;
  title: ReactNode;
  /**
   * `default` renders the inner hero (R15 inner ramp, stacks at <=1023px). `display`
   * renders the hub hero (6-stop ramp, 22% photo inset) — reserve for the one flagship hero.
   */
  titleSize?: 'default' | 'display';
  /**
   * The element carrying the title. `p` is for a Suspense `loading.tsx` fallback: streaming leaves the
   * fallback in the document beside the resolved page, so an h1 there would double the page's own h1.
   * Every `.nos-hero-title` rule applies to either element.
   */
  titleAs?: 'h1' | 'p';
  lede?: ReactNode;
  /** `theme` sets the inner lede as a show's theme line (italic serif, R70) rather than a standfirst. */
  ledeKind?: 'theme';
  /**
   * Hub: the hero body's remaining children (facts, CTAs, countdown) — rendered as
   * direct children of the body grid so the stacked order can move the facts after
   * the CTAs. Inner: a single optional link row below the standfirst.
   */
  actions?: ReactNode;
  /** The facts row under the lede (2-4 real values; fewer than two renders no row). */
  facts?: readonly HeroFact[];
  /** A link target per fact term (e.g. a `tel:` href): that fact's value renders as a link. */
  factLinks?: Readonly<Record<string, string>>;
  /** A short label above the h1 (e.g. "Legal"); rendered only where the page already has the string. */
  eyebrow?: ReactNode;
  /** An optional breadcrumb trail, rendered before the h1 (the checkout step's hub trail, r18). */
  crumbs?: ReactNode;
  /** The current page's name: draws the standard "National Show — {name}" trail when `crumbs` is not given. */
  crumbLabel?: string;
  /** Loads the image eagerly at high priority — reserve for the above-the-fold hero. */
  priority?: boolean;
  className?: string;
}

export async function NosHero({
  route,
  title,
  titleSize = 'default',
  titleAs = 'h1',
  lede,
  ledeKind,
  actions,
  eyebrow,
  facts,
  factLinks,
  crumbs,
  crumbLabel,
  priority = false,
  className = '',
}: NosHeroProps) {
  const isHub = titleSize === 'display';
  const kind = isHub ? 'hub' : 'inner';
  const photo = isHub ? heroPhotoFor(route) : heroCropFor(route);
  // An approved Hero Studio pick for the route replaces the photograph, crop, scrim and height at every size.
  const studio = heroSettingsFor('nos', route);
  const variant = photo || studio ? 'photo' : 'type';
  const heroFacts = normaliseHeroFacts(facts);
  const titleClass =
    !isHub && typeof title === 'string' && title.length > LONG_TITLE_CHARS
      ? 'nos-hero-title is-long'
      : 'nos-hero-title';
  const group = NO_SUBNAV_ROUTES.has(route) ? null : subNavGroupFor(route, await getVisibleNav());
  const head = (
    <>
      {eyebrow ? (
        <p data-nos-hero-eyebrow="" className="nos-hero-eyebrow">
          {eyebrow}
        </p>
      ) : null}
      {crumbs ??
        (crumbLabel ? (
          <nav className="nk-crumbs" aria-label="Breadcrumb">
            <Link href="/">National Orchid Show</Link>
            <span className="nk-crumb">
              <span className="nk-sep" aria-hidden="true">
                <span className="sr-only">–</span>
              </span>
              <span aria-current="page">{crumbLabel}</span>
            </span>
          </nav>
        ) : null)}
      {titleAs === 'p' ? (
        // Restates the heading rule in nos-theme.css (`.nos-theme :is(h1...)`), which a p misses,
        // so the fallback is identical to the h1 it stands in for on the first frame.
        <p className={titleClass} style={FALLBACK_TITLE_STYLE}>
          {title}
        </p>
      ) : (
        <h1 className={titleClass}>{title}</h1>
      )}
    </>
  );

  // The hub is a carousel once the studio holds a second slide (nosHubSettings); with one it is the hero as before.
  const slides = isHub && studio ? studioNosSlides() : null;
  const sectionClass = [
    'nos-on-dark',
    'nos-hero',
    `nos-hero-${kind}`,
    studio ? 'nos-hero-studio' : `nos-hero-${variant}`,
    slides ? 'nos-hero-carousel' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  const copy = (
    <div className="nos-hero-copy">
      {studio ? <StudioBottomScrim /> : null}
      {isHub ? (
        <>
          {head}
          <div className="nos-hero-body">
            {lede ? (
              <p data-nos-hero-lede="" data-nos-hero-text="lede" className="nos-hero-lede">
                {lede}
              </p>
            ) : null}
            {actions}
          </div>
          {slides ? <HeroCarouselNav slides={slides} /> : null}
        </>
      ) : (
        <>
          {head}
          {lede ? (
            <p
              data-nos-hero-lede=""
              data-nos-hero-text="lede"
              data-nos-lede={ledeKind}
              className="nos-hero-lede"
            >
              {lede}
            </p>
          ) : null}
          {heroFacts ? (
            <dl data-hero-facts="" data-fact-count={heroFacts.length} className="hero-facts">
              {heroFacts.map((fact) => (
                <div key={fact.term} data-hero-fact="">
                  <dt>{fact.term}</dt>
                  <dd>
                    {factLinks?.[fact.term] ? (
                      <a href={factLinks[fact.term]}>{fact.value}</a>
                    ) : (
                      fact.value
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {actions ? <div className="nos-hero-actions">{actions}</div> : null}
        </>
      )}
    </div>
  );

  if (slides) {
    return (
      <HeroCarouselRoot
        slides={slides}
        className={sectionClass}
        data-nos-hero={kind}
        data-nos-hero-variant={variant}
      >
        <HeroCarouselSlides slides={slides} />
        {copy}
      </HeroCarouselRoot>
    );
  }

  return (
    <>
      <section
        data-nos-hero={kind}
        data-nos-hero-variant={variant}
        data-hero-studio={studio ? '' : undefined}
        style={studio ? studioStyle(studio) : undefined}
        // nos-on-dark: every hero renders over near-black, so focus rings and status
        // colours inside it read the on-dark aliases (see nos-theme.css).
        className={sectionClass}
      >
        {studio ? <StudioHeroMedia page={studio} priority={priority} /> : null}
        {!studio && photo ? (
          <div
            data-nos-hero-media=""
            className="nos-hero-media"
            style={
              photo.objectPosition
                ? ({ '--nos-hero-pos': photo.objectPosition } as CSSProperties)
                : undefined
            }
          >
            {isHub ? (
              <div
                data-nos-hero-drift=""
                className="home-hero-drift absolute inset-0"
                style={
                  {
                    '--hero-interval': `${HUB_DRIFT_INTERVAL_MS}ms`,
                    '--hero-pos': HUB_DRIFT_ORIGIN,
                  } as CSSProperties
                }
              >
                <Image
                  src={photo.src}
                  alt=""
                  fill
                  priority={priority}
                  fetchPriority={priority ? 'high' : undefined}
                  sizes={HUB_PHOTO_SIZES}
                  quality={photo.src in heroSourceWidths ? FULL_BLEED_QUALITY : undefined}
                  className="nos-hero-img"
                />
              </div>
            ) : (
              <HeroPicture
                src={photo.src}
                priority={priority}
                sizes={innerPhotoSizes(photo.src)}
                className="nos-hero-img"
              />
            )}
          </div>
        ) : null}
        {!studio && isHub && photo ? <div aria-hidden="true" className="nos-hero-scrim" /> : null}
        {!studio && !isHub && photo ? (
          <div
            data-hero-scrim="copy"
            aria-hidden="true"
            className="nos-hero-copy-scrim"
            style={{ '--scrim-gradient': INNER_SCRIM } as CSSProperties}
          />
        ) : null}
        {copy}
      </section>
      {group && group.items.length > 1 ? (
        <NosSubNav
          label={`${group.heading} pages`}
          items={group.items}
          currentHref={group.currentHref}
          exact={group.exact}
        />
      ) : null}
    </>
  );
}
