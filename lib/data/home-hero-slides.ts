// Brad's 18 Nov instruction: eight full-resolution slides with a subtle automatic zoom.
// `position` sets both object-position and the zoom's transform-origin.
//
// The Hero Studio picks replace every slide's photograph (studioHomeSlides matches them by index), so each `alt` names
// the flower Brad picked, worded from the studio's photo inventory (PHOTOS[id].name in the Hero Studio artifact,
// https://claude.ai/artifact/H5363Md3GHrYQfQLn8PrXb), read 2 Dec 2026. A slide whose photo the inventory does not
// name gets the neutral "Orchid". `src` is only the fallback for a build without studio picks.

export interface HomeHeroSlide {
  key: string;
  src: string;
  /** The slide group's accessible label and the dot labels. The photograph itself is decorative (alt=""). */
  alt: string;
  position: string;
}

export const HOME_HERO_SLIDES: readonly HomeHeroSlide[] = [
  {
    // U22: "Vanda, violet cluster on bright green".
    key: 'vanda-violet',
    src: '/images/heroes/hero-home-1-zygopetalum-hendrik.jpg',
    alt: 'Violet Vanda orchids',
    position: '50% 45%',
  },
  {
    // U106: "Orange Phalaenopsis display".
    key: 'phalaenopsis-orange',
    src: '/images/heroes/hero-home-2-purple-phalaenopsis.jpg',
    alt: 'Orange Phalaenopsis orchids',
    position: '50% 45%',
  },
  {
    // U10: "Vanda, magenta on grey-green".
    key: 'vanda-magenta',
    src: '/images/heroes/hero-home-3-colmanara-hendrik.jpg',
    alt: 'Magenta Vanda orchid',
    position: '40% 40%',
  },
  {
    // U40: "Cattleya-type, lilac cluster with spotted lips".
    key: 'cattleya-lilac',
    src: '/images/heroes/hero-home-6-paphiopedilum-rust.jpg',
    alt: 'Lilac Cattleya-type orchids',
    position: '50% 40%',
  },
  {
    // U5: "Phalaenopsis, purple on black".
    key: 'phalaenopsis-purple',
    src: '/images/heroes/hero-home-5-dendrobium-hendrik.jpg',
    alt: 'Purple Phalaenopsis orchid',
    position: '55% 50%',
  },
  {
    // U7: "Phalaenopsis, magenta-blotched white".
    key: 'phalaenopsis-blotched',
    src: '/images/heroes/hero-home-4-paphiopedilum-yellow.jpg',
    alt: 'White Phalaenopsis orchid with magenta blotches',
    position: '50% 45%',
  },
  {
    // U14: "Vanda, purple and magenta".
    key: 'vanda-purple-magenta',
    src: '/images/heroes/hero-home-7-phalaenopsis-pink.jpg',
    alt: 'Purple and magenta Vanda orchid',
    position: '55% 45%',
  },
  {
    // U35: "Phalaenopsis, pink with bud stems on plain blush".
    key: 'phalaenopsis-pink-buds',
    src: '/images/heroes/hero-home-8-yellow-oncidium.jpg',
    alt: 'Pink Phalaenopsis orchid with buds',
    position: '50% 45%',
  },
];
