// Brad's 18 Nov instruction: eight full-resolution slides with a subtle automatic zoom.
// `position` sets both object-position and the zoom's transform-origin.
//
// The Hero Studio picks replace every slide's photograph (studioHomeSlides matches them by index), so each `alt`
// describes what Brad's picked photo shows, by colour and form only: no genus, since nothing on record identifies these
// photos (lead ruling, 2 Dec 2026). `src` is only the fallback for a build without studio picks.

export interface HomeHeroSlide {
  key: string;
  src: string;
  /** The slide group's accessible label and the dot labels. The photograph itself is decorative (alt=""). */
  alt: string;
  position: string;
}

export const HOME_HERO_SLIDES: readonly HomeHeroSlide[] = [
  {
    key: 'slide-0',
    src: '/images/heroes/hero-home-1-zygopetalum-hendrik.jpg',
    alt: 'Violet orchids on green',
    position: '50% 45%',
  },
  {
    key: 'slide-1',
    src: '/images/heroes/hero-home-2-purple-phalaenopsis.jpg',
    alt: 'Orange orchid display',
    position: '50% 45%',
  },
  {
    key: 'slide-2',
    src: '/images/heroes/hero-home-3-colmanara-hendrik.jpg',
    alt: 'Magenta orchid on grey-green',
    position: '40% 40%',
  },
  {
    key: 'slide-3',
    src: '/images/heroes/hero-home-6-paphiopedilum-rust.jpg',
    alt: 'Lilac orchids with spotted lips',
    position: '50% 40%',
  },
  {
    key: 'slide-4',
    src: '/images/heroes/hero-home-5-dendrobium-hendrik.jpg',
    alt: 'Purple orchid on black',
    position: '55% 50%',
  },
  {
    key: 'slide-5',
    src: '/images/heroes/hero-home-4-paphiopedilum-yellow.jpg',
    alt: 'White orchid with magenta blotches',
    position: '50% 45%',
  },
  {
    key: 'slide-6',
    src: '/images/heroes/hero-home-7-phalaenopsis-pink.jpg',
    alt: 'Purple and magenta orchid',
    position: '55% 45%',
  },
  {
    key: 'slide-7',
    src: '/images/heroes/hero-home-8-yellow-oncidium.jpg',
    alt: 'Pink orchid with bud stems',
    position: '50% 45%',
  },
];
