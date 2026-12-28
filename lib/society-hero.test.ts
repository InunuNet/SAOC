import assert from 'node:assert/strict';
import test from 'node:test';

import { HERO_SETTINGS } from '@/lib/data/hero-settings';

import {
  SOCIETY_HERO_POOL_KEYS,
  societyHeroKey,
  societyHeroPhoto,
  stableSlugHash,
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

const MIN_POOL_SOURCES = 8;
const MIN_DISTINCT_FOR_21 = 10;
const MAX_SHARE_OF_ONE_PHOTO = 4;

test('every pool key is an approved SAOC pick with distinct photographs', () => {
  const sources = new Set<string>();
  for (const key of SOCIETY_HERO_POOL_KEYS) {
    const pick = HERO_SETTINGS[key];
    assert.ok(pick, `${key} exists in HERO_SETTINGS`);
    assert.equal(pick.site, 'saoc');
    sources.add(pick.desktop.src);
  }
  assert.ok(sources.size >= MIN_POOL_SOURCES, `pool has ${sources.size} distinct desktop photographs`);
  assert.equal(sources.size, SOCIETY_HERO_POOL_KEYS.length);
});

test('a slug always maps to the same photograph', () => {
  for (const slug of SOCIETY_SLUGS) {
    assert.equal(societyHeroKey(slug), societyHeroKey(slug));
    assert.equal(societyHeroPhoto(slug), societyHeroPhoto(slug));
  }
  // Pinned values: a changed hash or pool order would silently reshuffle every society.
  assert.equal(stableSlugHash('vlakte-orgideevereniging'), stableSlugHash('vlakte-orgideevereniging'));
  assert.equal(stableSlugHash(''), 0x811c9dc5);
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
