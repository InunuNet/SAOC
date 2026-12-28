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
 * The approved SAOC picks a society hero draws from, by their key in HERO_SETTINGS. No two share a desktop or
 * phone photograph. Left out: the saoc-home-* picks (their desktop scrim is on the left, so a society heading
 * sits on the bright blooms), saoc-terms (same phone photograph as saoc-privacy) and saoc-refunds (reuses a
 * photograph already in the pool).
 * Order is part of the contract: reordering changes which society gets which photograph.
 */
export const SOCIETY_HERO_POOL_KEYS: readonly string[] = [
  'saoc-about',
  'saoc-contact',
  'saoc-event',
  'saoc-events',
  'saoc-judging',
  'saoc-privacy',
  'saoc-societies',
  'saoc-sponsors',
];

// FNV-1a, 32 bit, then the murmur3 fmix32 finaliser: FNV's low bits alone depend only on the low bits of the
// input, too weak for a pool this small. The salt is fixed so that the 21 societies put at most 3 on one
// photograph and leave none unused (lib/society-hero.test.ts).
const SPREAD_SALT = '68:';
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const FMIX_MULTIPLIER_1 = 0x85ebca6b;
const FMIX_MULTIPLIER_2 = 0xc2b2ae35;

export function stableSlugHash(slug: string): number {
  let hash = FNV_OFFSET_BASIS;
  const salted = SPREAD_SALT + slug;
  for (let index = 0; index < salted.length; index += 1) {
    hash ^= salted.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  hash = Math.imul(hash ^ (hash >>> 16), FMIX_MULTIPLIER_1);
  hash = Math.imul(hash ^ (hash >>> 13), FMIX_MULTIPLIER_2);
  return (hash ^ (hash >>> 16)) >>> 0;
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
