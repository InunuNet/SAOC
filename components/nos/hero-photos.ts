// =============================================================
// NOS — components/nos/hero-photos.ts
// The ONE map of which NOS route owns which photograph.
//
// Hub: the hub's full-bleed photograph (NOS Design R29, CONFIRMED map).
//
// Inner routes (NOS Design NH3 final, PR-B inputs 2026-10-24): each route shows one of seven
// crops, cut from the original studio photographs to public/images/nos-hero-<code>.jpg
// (rects in .agent/memory/project/specs/nos-pagehero/goldens/crop-map.json). The route table maps
// the internal route to its crop code and heroCropFor() resolves a sub-route by longest path
// prefix, so /vendors/apply inherits /vendors. A crop is used at most once within a menu
// group (G3). A route with no crop and no inheritable prefix gets the typographic hero (G6),
// never a random or repeated crop. The 13-photo Ormerod set in branding/ is NOT rights-cleared
// (guardrail D5).
// 26 Nov 2026 (Brad: the SAOC hero system, zoomed out): the files under /images/heroes/ are full-width
// 2:1 cuts of their originals at native resolution (Hendrik Schoeman's 3000x4000 originals, the Commons
// originals in stock-photos/, and the 3000x2000 home sources for the two phalaenopsis), S3a and D1 mirrored
// so the bloom sits right of the copy. H4b, PK3 and Y1 are their own originals, used whole.
// Variant A's locked 4.8:1 box (26 Nov) is withdrawn (Brad, 30 Nov 2026): it showed only the middle 37-42% of
// each file's height, so the flowers became fragments. See HERO_CROPS for the 2:1 frame.
// Photo test (Brad, 27 Nov 2026, on the About comparisons): a sharp photograph with a flower, not a single
// petal or a leaf, on the right and darker on the left behind the copy. S1b, S2c, H4b, PK3 and Y1 failed it
// (H4b, PK3 and Y1 also upscaled) and are retired here; HB1 (Hendrik's Habenaria, mirrored, cut on a flower)
// and PH1 (the design pack's pink Phalaenopsis, used whole) joined.
// =============================================================

export interface NosHeroPhoto {
  src: string;
  /**
   * The photograph's focal point (NosHero passes it to the CSS as `--nos-hero-pos`). The hub's
   * mock `object-position: 68% 50%` lives in the hero CSS; inner crops centre their flower.
   */
  objectPosition?: string;
}

export const HERO_PHOTOS: Readonly<Record<string, NosHeroPhoto>> = {
  '/national-show': { src: '/images/heroes/hero-nos-hub-cattleya-white.jpg', objectPosition: '50% 50%' },
};

export type NosCropCode = 'S3a' | 'S3b' | 'S2a' | 'H4a' | 'D1' | 'PK1' | 'HB1' | 'PH1';

export const HERO_CROPS: Readonly<Record<NosCropCode, NosHeroPhoto>> = {
  // Zoomed out (Brad, 30 Nov 2026: "zoom out so you see the flower"). The hero frame is 2:1 (the band below
  // 1024, the photo frame from 1024: nos-structure.css), so a 2:1 file shows whole wherever the frame is 2:1.
  // Where 62% of the hero is narrower (1024 to about 1400) the frame keeps about 75% of the file's width at
  // least; the x of each objectPosition centres that window on the flower, measured on the file's pixels
  // (flower span as a share of the width in the comment), so the whole flower stays in it.
  // Colmanara, the upper flower 33-82%.
  S3a: { src: '/images/heroes/hero-nos-about-colmanara-hendrik.jpg', objectPosition: '70% 50%' },
  // Dendrobium, the front flower 13-60%.
  S3b: { src: '/images/heroes/hero-nos-programme-dendrobium-hendrik.jpg', objectPosition: '30% 50%' },
  // Phalaenopsis, both open flowers 38-95%.
  S2a: { src: '/images/heroes/hero-nos-conferences-purple-phalaenopsis.jpg', objectPosition: '85% 50%' },
  // Phalaenopsis, the centre flower 34-73%.
  H4a: { src: '/images/heroes/hero-nos-faq-pink-phalaenopsis.jpg', objectPosition: '55% 50%' },
  // Paphiopedilum, petal tip to petal tip 19-88%, the dorsal sepal and pouch on the full height.
  D1: { src: '/images/heroes/hero-nos-symposium-paphiopedilum-rust.jpg', objectPosition: '64% 50%' },
  // Zygopetalum, the front flower 21-74%.
  PK1: { src: '/images/heroes/hero-nos-expect-zygopetalum-hendrik.jpg', objectPosition: '40% 50%' },
  // Habenaria, cut centred at 48% of the original's height; the centre flower 40-70%.
  HB1: { src: '/images/heroes/hero-nos-wosa-habenaria-hendrik.jpg', objectPosition: '50% 50%' },
  // The 3456x5184 portrait original whole: a 2:1 frame shows a third of its height, and 22% puts that
  // window on the top bloom (17-45% of the height), whole.
  PH1: { src: '/images/orchid-pink.jpg', objectPosition: '50% 22%' },
};

export const ROUTE_CROPS: Readonly<Record<string, NosCropCode>> = {
  // Visit
  '/national-show/about': 'S3a',
  '/national-show/what-to-expect': 'PK1',
  '/national-show/plan-your-visit': 'S2a',
  '/national-show/faq': 'H4a',
  // Programme
  '/national-show/programme': 'S3b',
  '/national-show/workshops': 'PH1',
  '/national-show/symposium': 'D1',
  '/national-show/wosa-conference': 'HB1',
  '/national-show/conferences': 'S2a',
  '/national-show/plant-entry': 'PK1',
  // Vendors
  '/national-show/vendors': 'HB1',
  // The show
  '/tickets': 'S3a',
  '/national-show/sponsors': 'PH1',
  '/national-show/archive': 'D1',
  // Outside the menu groups
  '/national-show/contact': 'H4a',
  '/national-show/photo-credits': 'S3b',
  '/national-show/sa-exhibitors': 'PK1',
  '/national-show/international-guests': 'H4a',
  '/national-show/media-kit': 'D1',
  '/privacy': 'S3b',
  '/terms': 'S2a',
  '/refunds': 'PH1',
  '/newsletter/unsubscribe': 'S2a',
};

export function heroPhotoFor(route: string): NosHeroPhoto | null {
  return HERO_PHOTOS[route] ?? null;
}

/** The inner-hero crop for a route: the longest mapped path prefix wins; null means the typographic hero. */
export function heroCropFor(route: string): NosHeroPhoto | null {
  let bestPrefix: string | null = null;
  for (const prefix of Object.keys(ROUTE_CROPS)) {
    const matches = route === prefix || route.startsWith(`${prefix}/`);
    if (matches && (bestPrefix === null || prefix.length > bestPrefix.length)) bestPrefix = prefix;
  }
  return bestPrefix === null ? null : HERO_CROPS[ROUTE_CROPS[bestPrefix]];
}
