// =============================================================
// SAOC — lib/data/saoc-hero-photos.ts
// The ONE map of which photograph and which crop each SAOC route's hero uses, applied by
// components/ui/RouteHero.tsx. The picks are NOS Design's of 2026-10-25/26 (mission saoc-inner-heroes,
// goldens/crop-map.json): the bloom sits bottom-left (0-44% of the hero) and the copy starts at 52%.
// A name ending in -flip, or a cut such as orchid-violet-about, is a build-time derived source
// (lib/hero-derived-sources.json, scripts/generate-image-variants.mjs): the flip is a file, never a CSS
// transform. `objectPosition` is the ruled crop. A route with `typographic: true` has no photograph
// (the solid sage hero).
// =============================================================

import derivedSources from '@/lib/hero-derived-sources.json';
import studioSources from '@/lib/hero-studio-sources.json';

export type SaocHeroPhoto =
  | { typographic?: false; src: string; objectPosition: string }
  | { typographic: true };

export const SAOC_HERO_PHOTOS: Readonly<Record<string, SaocHeroPhoto>> = {
  '/about': { src: '/images/orchid-pink-about.jpg', objectPosition: '0% 50%' },
  '/societies': { src: '/images/orchid-purple-flip.jpg', objectPosition: '0% 20%' },
  '/judging': { src: '/images/heroes/hero-saoc-judging-colmanara-hendrik.jpg', objectPosition: '0% 50%' },
  '/events': { src: '/images/heroes/hero-saoc-events-habenaria-hendrik.jpg', objectPosition: '0% 50%' },
  '/sponsors': { src: '/images/heroes/hero-saoc-sponsors-cattleya-white-wide.jpg', objectPosition: '0% 50%' },
  '/contact': { src: '/images/orchid-violet-contact.jpg', objectPosition: '0% 80%' },
  '/events/[slug]': { src: '/images/heroes/hero-saoc-event-yellow-oncidium.jpg', objectPosition: '0% 50%' },
  // Typographic: solid sage, no photograph (HM-7 /404 and /events/submit, HM-6 (b) /societies/[slug]).
  '/societies/[slug]': { typographic: true },
  '/events/submit': { typographic: true },
  '/404': { typographic: true },
  '/members': { typographic: true },
  '/memorandum-of-incorporation': { typographic: true },
  '/media-kit': { typographic: true },
  '/privacy': { typographic: true },
  '/photo-credits': { typographic: true },
  '/terms': { typographic: true },
  '/refunds': { typographic: true },
};

export function saocHeroPhoto(route: string): SaocHeroPhoto {
  const photo = SAOC_HERO_PHOTOS[route];
  if (!photo) throw new Error(`saocHeroPhoto: no hero photograph mapped for ${route}`);
  return photo;
}

// Pixel size of the originals in public/images that a hero or band uses directly.
const ORIGINAL_SIZES: Readonly<Record<string, readonly [number, number]>> = {
  '/images/orchid-dark.jpg': [5184, 3456],
  '/images/orchid-purple.jpg': [5308, 4160],
  '/images/orchid-violet.jpg': [7327, 4885],
  '/images/heroes/hero-home-1-zygopetalum-hendrik.jpg': [3000, 2000],
  '/images/heroes/hero-home-2-purple-phalaenopsis.jpg': [3000, 2000],
  '/images/heroes/hero-home-3-colmanara-hendrik.jpg': [3000, 2000],
  '/images/heroes/hero-home-4-paphiopedilum-yellow.jpg': [3000, 2000],
  '/images/heroes/hero-home-5-dendrobium-hendrik.jpg': [3000, 2000],
  '/images/heroes/hero-home-6-paphiopedilum-rust.jpg': [3000, 2000],
  '/images/heroes/hero-home-7-phalaenopsis-pink.jpg': [3000, 2000],
  '/images/heroes/hero-home-8-yellow-oncidium.jpg': [3000, 2000],
  '/images/orchid-pink-about.jpg': [3000, 1000],
  '/images/heroes/hero-saoc-judging-colmanara-hendrik.jpg': [3000, 1000],
  '/images/heroes/hero-saoc-events-habenaria-hendrik.jpg': [3000, 1000],
  '/images/heroes/hero-saoc-sponsors-cattleya-white-wide.jpg': [3000, 1010],
  '/images/heroes/hero-saoc-event-yellow-oncidium.jpg': [3000, 1000],
  // The NOS inner hero sources (components/nos/hero-photos.ts): full-width 2:1 cuts of the originals (26 Nov 2026).
  '/images/heroes/hero-nos-about-colmanara-hendrik.jpg': [3000, 1500],
  '/images/heroes/hero-nos-programme-dendrobium-hendrik.jpg': [3000, 1500],
  '/images/heroes/hero-nos-workshops-cattleya-apricot-hendrik.jpg': [3000, 1500],
  '/images/heroes/hero-nos-expect-zygopetalum-hendrik.jpg': [3000, 1500],
  '/images/heroes/hero-nos-conferences-purple-phalaenopsis.jpg': [3000, 1500],
  '/images/heroes/hero-nos-faq-pink-phalaenopsis.jpg': [3000, 1500],
  '/images/heroes/hero-nos-plan-paphiopedilum-yellow-wide.jpg': [3872, 1936],
  '/images/heroes/hero-nos-symposium-paphiopedilum-rust.jpg': [5184, 2592],
  '/images/heroes/hero-nos-wosa-habenaria-hendrik.jpg': [3000, 1500],
  '/images/orchid-pink.jpg': [3456, 5184],
  // The Hero Studio photographs, and the repo files the studio picks reuse (scripts/build-hero-settings.mjs).
  ...(studioSources as Readonly<Record<string, readonly [number, number]>>),
};
const ASPECT_PRECISION = 1000;

/**
 * Width over height of a hero source file: a derived cut from its manifest rect, an original from its
 * pixel size. Rounded UP to 3 places, so a `sizes` computed from it never requests a hair too little.
 * The callers derive `sizes` from it (a height-driven cover box needs boxHeight x aspect, not 100vw).
 */
export function heroSourceAspect(src: string): number {
  const cut = derivedSources.find((entry) => `/images/${entry.name}.jpg` === src);
  const size = cut
    ? ([cut.rect.x1 - cut.rect.x0, cut.rect.y1 - cut.rect.y0] as const)
    : ORIGINAL_SIZES[src];
  if (!size) throw new Error(`heroSourceAspect: no pixel size known for ${src}`);
  return Math.ceil((size[0] / size[1]) * ASPECT_PRECISION) / ASPECT_PRECISION;
}
