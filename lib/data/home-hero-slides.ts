// Brad's 18 Nov instruction: eight full-resolution slides with a subtle automatic zoom.
// `position` sets both object-position and the zoom's transform-origin.

export interface HomeHeroSlide {
  key: string;
  src: string;
  /** The slide group's accessible label and the dot labels. The photograph itself is decorative (alt=""). */
  alt: string;
  position: string;
}

export const HOME_HERO_SLIDES: readonly HomeHeroSlide[] = [
  {
    key: 'zygopetalum',
    src: '/images/heroes/hero-home-1-zygopetalum-hendrik.jpg',
    alt: 'Zygopetalum orchid',
    position: '50% 45%',
  },
  {
    key: 'phalaenopsis-purple',
    src: '/images/heroes/hero-home-2-purple-phalaenopsis.jpg',
    alt: 'Phalaenopsis orchid',
    position: '50% 45%',
  },
  {
    key: 'colmanara',
    src: '/images/heroes/hero-home-3-colmanara-hendrik.jpg',
    alt: 'Colmanara orchid',
    position: '40% 40%',
  },
  {
    key: 'paphiopedilum-rust',
    src: '/images/heroes/hero-home-6-paphiopedilum-rust.jpg',
    alt: 'Paphiopedilum orchid',
    position: '50% 40%',
  },
  {
    key: 'dendrobium-pair',
    src: '/images/heroes/hero-home-5-dendrobium-hendrik.jpg',
    alt: 'Dendrobium orchid',
    position: '55% 50%',
  },
  {
    key: 'paphiopedilum-yellow',
    src: '/images/heroes/hero-home-4-paphiopedilum-yellow.jpg',
    alt: 'Paphiopedilum orchid',
    position: '50% 45%',
  },
  // Slides 7 and 8 name the flowers Brad picked in the Hero Studio (studioHomeSlides matches picks by index): a pink
  // Vanda (U14) and a pale pink Phalaenopsis with buds (U35), read 2 Dec 2026. `src` stays the no-studio fallback.
  {
    key: 'vanda-pink',
    src: '/images/heroes/hero-home-7-phalaenopsis-pink.jpg',
    alt: 'Vanda orchid',
    position: '55% 45%',
  },
  {
    key: 'phalaenopsis-pink-buds',
    src: '/images/heroes/hero-home-8-yellow-oncidium.jpg',
    alt: 'Phalaenopsis orchid with buds',
    position: '50% 45%',
  },
];
