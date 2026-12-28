// =============================================================
// SAOC — lib/society-hero.ts
// The hero photograph of a society page (/societies/[slug]). Every society gets one of the approved Hero
// Studio picks below, chosen by a stable hash of its slug: the same slug always gets the same photograph, on
// every render and every build (no Math.random, no request-time state), and the 21 societies spread over the
// pool. The picks are the studio's own (lib/data/hero-settings.ts): crop, frame height and scrim per size, with
// the bloom clear of the copy column, so nothing new is designed here (docs/rules/no-invention.md).
// =============================================================

import { HERO_SETTINGS } from '@/lib/data/hero-settings';
import type { HeroPageSettings } from '@/lib/hero-studio';

/**
 * The approved SAOC picks a society hero draws from, by their key in HERO_SETTINGS. One pick per distinct
 * photograph (the refunds and home-7 picks reuse a photograph already in the pool, so they stay out; home-2 is a
 * bright orange bloom the white heading cannot hold contrast over at 1440, found in the screenshots).
 * Order is part of the contract: reordering changes which society gets which photograph.
 */
export const SOCIETY_HERO_POOL_KEYS: readonly string[] = [
  'saoc-about',
  'saoc-contact',
  'saoc-event',
  'saoc-events',
  'saoc-judging',
  'saoc-privacy',
  'saoc-terms',
  'saoc-societies',
  'saoc-sponsors',
  'saoc-home-1',
  'saoc-home-3',
  'saoc-home-4',
  'saoc-home-5',
  'saoc-home-6',
  'saoc-home-8',
];

// FNV-1a, 32 bit: a small, fixed, well-spread string hash.
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export function stableSlugHash(slug: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < slug.length; index += 1) {
    hash ^= slug.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/** The pool key a society slug maps to. Pure and deterministic. */
export function societyHeroKey(slug: string): string {
  const key = SOCIETY_HERO_POOL_KEYS[stableSlugHash(slug) % SOCIETY_HERO_POOL_KEYS.length];
  if (key === undefined) throw new Error('societyHeroKey: the society hero pool is empty');
  return key;
}

/** The approved Hero Studio pick a society page's hero renders. */
export function societyHeroPhoto(slug: string): HeroPageSettings {
  const key = societyHeroKey(slug);
  const pick = HERO_SETTINGS[key];
  if (!pick) throw new Error(`societyHeroPhoto: no Hero Studio pick named ${key}`);
  return pick;
}
