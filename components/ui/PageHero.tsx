// =============================================================
// SAOC — components/ui/PageHero.tsx
// Server Component — shared hero for interior pages (mission saoc-inner-heroes, NOS Design 2026-10-26).
// From 1024px the photograph is full bleed with its bloom bottom-left (the left 34% is the bare
// photograph) and the copy in a left-aligned column that starts at 52%, on an eased scrim local to
// that column. The hero and everything in it scale with the viewport width (globals.css).
// Below 1024px the photograph stays full bleed behind the copy, which fills the width on an even scrim.
// With no `image` the same geometry and copy column sit on solid sage.
// =============================================================

import type { CSSProperties, ReactNode } from 'react';
import { HeroPicture } from '@/components/ui/HeroPicture';
import { normaliseHeroFacts, type HeroFact } from '@/lib/hero-facts';
import { heroSourceAspect } from '@/lib/data/saoc-hero-photos';
import { StudioBottomScrim, StudioHeroMedia } from '@/components/ui/StudioHeroLayers';
import { studioStyle, type HeroPageSettings } from '@/lib/hero-studio';
import { copyScrimGradient, desktopCoverSize, fixedHeightCoverSize } from '@/lib/interior-hero';

interface PageHeroProps {
  /** The photograph (a path in public/images). Omit it for the typographic hero. */
  image?: string;
  /** CSS object-position of the photograph: the ruled crop for the route. */
  imagePosition?: string;
  eyebrow?: string;
  heading: ReactNode;
  lede?: string;
  /** The page's leading facts (2 to 4), rendered under the lede and above `actions`. */
  facts?: readonly HeroFact[];
  /** How the facts sit: centred (the default) or left-aligned from the h1 edge (the event hero). */
  factsAlign?: 'center' | 'start';
  /** Rendered under the lede, e.g. a call to action. */
  actions?: ReactNode;
  /** Marks the routes the PG-1 content-driven spacing exempts (the show band that follows stays flush). */
  exempt?: boolean;
  /**
   * The route's approved Hero Studio pick (lib/hero-studio.ts `heroSettingsFor`). When given, the photograph,
   * crop, scrim and height are the pick's at each size, and `image` and `imagePosition` are not used.
   */
  studio?: HeroPageSettings | null;
}

// From 1024px the box is 600/2048 of the width tall (29.3vw), so a source wider than the box is height-driven.
// The copy can make it taller than that between 1024 and about 1400px (the event hero with facts measures
// 407px at 1024 and 415px at 1280), so the box height is taken as at least 420px (lib/interior-hero.ts).
// Below 1024px the hero is content-tall, about this many px on a phone.
const STACKED_BOX_HEIGHT = 520;
const STACK_BELOW_QUERY = '(max-width: 1023px)';
// The copy zone: the scrim is clear through the bloom side (34%), eases in over the shared stops
// (lib/hero-scrim.ts) and reaches its full strength by 52%, where the copy column starts (HM-5).
// Sage only (--primary-800), no wash over the bloom.
const SCRIM_BACKGROUND = copyScrimGradient('34 40 31');

export function PageHero({
  image,
  imagePosition = '50% 50%',
  eyebrow,
  heading,
  lede,
  facts,
  factsAlign = 'center',
  actions,
  exempt = false,
  studio = null,
}: PageHeroProps) {
  const heroFacts = normaliseHeroFacts(facts);
  const aspect = image ? heroSourceAspect(image) : null;
  // A cover image is driven by the longer of box width and box height x aspect.
  const sizes =
    aspect === null
      ? undefined
      : `${STACK_BELOW_QUERY} ${fixedHeightCoverSize(STACKED_BOX_HEIGHT, aspect)}, ${desktopCoverSize(aspect)}`;

  return (
    <section
      data-page-hero
      data-page-hero-variant={image || studio ? undefined : 'type'}
      data-hero-exempt={exempt ? '' : undefined}
      data-hero-studio={studio ? '' : undefined}
      style={studio ? studioStyle(studio) : undefined}
      className="relative isolate flex items-center overflow-hidden bg-primary-800"
    >
      {studio ? <StudioHeroMedia page={studio} priority /> : null}
      {!studio && image ? (
        <>
          <div data-page-hero-media className="absolute inset-0">
            <HeroPicture
              src={image}
              priority
              sizes={sizes}
              className="object-cover"
              style={{ objectPosition: imagePosition }}
            />
          </div>
          <div
            data-hero-scrim="copy"
            aria-hidden="true"
            className="absolute inset-0"
            style={{ '--scrim-gradient': SCRIM_BACKGROUND } as CSSProperties}
          />
        </>
      ) : null}
      <div
        data-page-hero-copy
        className="relative z-10 flex w-full flex-col items-start px-[var(--container-pad)] text-left lg:ml-[52%] lg:w-[min(48%,max(calc(var(--container-max)/2_-_2%),calc(var(--u)*651)))] lg:pl-0"
      >
        {studio ? <StudioBottomScrim /> : null}
        {eyebrow ? (
          <span
            data-page-hero-eyebrow
            className="inline-flex items-center rounded-full border border-white/25 bg-[var(--primary-800)]/60 font-mono uppercase tracking-[0.18em] text-ivory"
          >
            {eyebrow}
          </span>
        ) : null}
        <h1
          className="max-w-3xl font-serif tracking-[-0.015em] font-light leading-[1.05] text-ivory"
        >
          {heading}
        </h1>
        {lede ? (
          <p
            data-page-hero-lede
            className="max-w-2xl font-sans leading-[1.55] text-ivory text-pretty"
          >
            {lede}
          </p>
        ) : null}
        {heroFacts ? (
          <dl
            data-hero-facts
            data-fact-count={heroFacts.length}
            data-facts-align={factsAlign}
            className="hero-facts"
          >
            {heroFacts.map((fact) => (
              <div key={fact.term} data-hero-fact>
                <dt>{fact.term}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {actions ? <div className="[&>div]:justify-start">{actions}</div> : null}
      </div>
    </section>
  );
}
