// =============================================================
// NOS — lib/data/stub-photo-pool.ts
// The pool of portrait orchid photographs the ticket stubs draw from (Brad, 1 Dec 2026: portrait
// photos showing more than one flower, randomised). Each page draws distinct photographs for the
// stubs it shows, on the server, and hands them down as props, so the server HTML and the client
// hydration always agree. `focus` is the CSS object-position that puts several open blooms in
// the wide strip the stacked card shows. Credits: lib/data/photo-credits.ts.
// =============================================================

export interface StubPhoto {
  /** Public path of the 600x900 photograph. */
  src: string;
  /** CSS object-position of the photograph inside the stub. */
  focus: string;
}

const POOL_DIR = '/images/stubs/pool';

export const STUB_PHOTO_POOL: readonly StubPhoto[] = [
  { src: `${POOL_DIR}/u44-phalaenopsis-burgundy-white.jpg`, focus: '50% 40%' },
  { src: `${POOL_DIR}/u50-cymbidium-crimson.jpg`, focus: '50% 30%' },
  { src: `${POOL_DIR}/u49-cymbidium-orange.jpg`, focus: '50% 25%' },
  { src: `${POOL_DIR}/u52-cymbidium-yellow.jpg`, focus: '50% 35%' },
  { src: `${POOL_DIR}/u65-phalaenopsis-magenta.jpg`, focus: '50% 40%' },
  { src: `${POOL_DIR}/u68-phalaenopsis-lilac.jpg`, focus: '50% 50%' },
  { src: `${POOL_DIR}/u43-phalaenopsis-violet.jpg`, focus: '50% 40%' },
  { src: `${POOL_DIR}/u58-phalaenopsis-striped.jpg`, focus: '50% 35%' },
  { src: `${POOL_DIR}/u75-dendrobium-lilac.jpg`, focus: '50% 25%' },
  { src: `${POOL_DIR}/u81-dendrobium-violet.jpg`, focus: '50% 50%' },
  { src: `${POOL_DIR}/u61-dendrobium-magenta.jpg`, focus: '50% 70%' },
  { src: `${POOL_DIR}/u99-phalaenopsis-white.jpg`, focus: '50% 45%' },
  { src: `${POOL_DIR}/u98-phalaenopsis-pink-white.jpg`, focus: '60% 70%' },
  { src: `${POOL_DIR}/u53-vanda-blue.jpg`, focus: '50% 40%' },
  { src: `${POOL_DIR}/u70-phalaenopsis-peach.jpg`, focus: '50% 50%' },
  { src: `${POOL_DIR}/u89-vanda-yellow.jpg`, focus: '50% 60%' },
];

/** A source of numbers in [0, 1): Math.random on the server, a seeded generator in tests. */
export type RandomSource = () => number;

/** A small seeded generator (mulberry32), so a test can fix the draw. */
export function seededRandom(seed: number): RandomSource {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(photos: readonly StubPhoto[], random: RandomSource): StubPhoto[] {
  const order = [...photos];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/**
 * One photograph per key, all distinct while the pool lasts (a page with more stubs than the
 * pool holds reuses photographs only after every one has been shown). Call it on the server,
 * once per render, and pass the result down as props; never from client render.
 */
export function drawStubPhotos<Key extends string>(
  keys: readonly Key[],
  random: RandomSource = Math.random,
  pool: readonly StubPhoto[] = STUB_PHOTO_POOL
): Record<Key, StubPhoto> {
  if (pool.length === 0) throw new Error('drawStubPhotos: the stub photo pool is empty');
  const order = shuffled(pool, random);
  const drawn = {} as Record<Key, StubPhoto>; // filled for every key in the loop below
  keys.forEach((key, index) => {
    drawn[key] = order[index % order.length];
  });
  return drawn;
}

/** One photograph for a page that shows a single stub. */
export function drawStubPhoto(random: RandomSource = Math.random): StubPhoto {
  return drawStubPhotos(['stub'], random).stub;
}
