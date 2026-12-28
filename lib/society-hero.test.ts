import assert from 'node:assert/strict';
import test from 'node:test';

import { HERO_SETTINGS } from '@/lib/data/hero-settings';

import {
  SOCIETY_HERO_POOL_KEYS,
  societyHeroKey,
  societyHeroPhoto,
} from './society-hero';

// The 21 society slugs on the live sitemap (28 Dec 2026).
const SOCIETY_SLUGS: readonly string[] = [
  'alfred-county-orchid-society',
  'border-orchid-society',
  'cape-orchid-society',
  'east-rand-orchid-society',
  'eastern-province-orchid-society',
  'gonubie-orchid-society',
  'highway-orchid-society',
  'lowveld-orchid-group',
  'natal-orchid-society',
  'northern-gauteng-orchid-society',
  'orchid-society-of-the-southern-cape',
  'phalaborwa-orchid-society',
  'pietermaritzberg-orchid-society',
  'plantae-orchid-group',
  'rustenburg-orchid-society',
  'tygerberg-orchid-group',
  'vlakte-orgideevereniging',
  'walker-bay-orchid-society',
  'witwatersrand-orchid-society',
  'wolkberg-orchid-society',
  'zululand-orchid-society',
];

const MIN_DISTINCT_FOR_21 = 8;
const MAX_SHARE_OF_ONE_PHOTO = 4;

/** The photograph behind a source path: folder, flip and cut do not make it another photograph. */
function photoId(src: string): string {
  return src.replace(/^.*\//, '').replace(/(-flip|-cut-[0-9a-f]+)?\.jpg$/, '');
}

test('every pool key is an approved SAOC pick', () => {
  for (const key of SOCIETY_HERO_POOL_KEYS) {
    const pick = HERO_SETTINGS[key];
    assert.ok(pick, `${key} exists in HERO_SETTINGS`);
    assert.equal(pick.site, 'saoc');
  }
});

test('photoId treats flipped and cut variants of a file as the same photograph', () => {
  // Made-up names on purpose: scripts/lib/referenced-hero-sources.mjs scans lib/, tests included, and a
  // real hero path here would change which sources the build thinks the site uses.
  assert.equal(photoId('/images/sample-A-flip.jpg'), 'sample-A');
  assert.equal(photoId('/images/heroes/sample-A.jpg'), 'sample-A');
  assert.equal(photoId('/images/sample-B-cut-0a1b2c.jpg'), 'sample-B');
});

test('no two pool picks share a desktop or phone photograph', () => {
  for (const size of ['desktop', 'phone'] as const) {
    const photos = SOCIETY_HERO_POOL_KEYS.map((key) => photoId(HERO_SETTINGS[key]![size].src));
    assert.equal(new Set(photos).size, photos.length, `${size}: ${photos.join(', ')}`);
  }
});

test('a slug always maps to the same photograph', () => {
  for (const slug of SOCIETY_SLUGS) {
    assert.equal(societyHeroKey(slug), societyHeroKey(slug));
    assert.equal(societyHeroPhoto(slug), societyHeroPhoto(slug));
  }
  // Pinned values: a changed hash or pool order would silently reshuffle every society.
  assert.equal(societyHeroKey('cape-orchid-society'), 'saoc-event');
  assert.equal(societyHeroKey('natal-orchid-society'), 'saoc-privacy');
});

test('the 21 societies spread over the pool', () => {
  const counts = new Map<string, number>();
  for (const slug of SOCIETY_SLUGS) {
    const src = societyHeroPhoto(slug).desktop.src;
    counts.set(src, (counts.get(src) ?? 0) + 1);
  }
  assert.ok(counts.size >= MIN_DISTINCT_FOR_21, `${counts.size} distinct photographs`);
  assert.ok(Math.max(...counts.values()) <= MAX_SHARE_OF_ONE_PHOTO, 'no photograph dominates');
});

test('different slugs are not all mapped to one key', () => {
  const keys = new Set(SOCIETY_SLUGS.map(societyHeroKey));
  assert.ok(keys.size > 1);
});
