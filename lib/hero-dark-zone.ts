// =============================================================
// SAOC - lib/hero-dark-zone.ts
// The dark zone of a Hero Studio fade: how far the copy may run and stay readable (hero-fit, Brad 1 Dec 2026).
// Data-free, so the carousels (Client Components) can use it without bundling lib/data/hero-settings.ts.
// =============================================================

import type { HeroScrim } from '@/lib/hero-studio';

/** The darkest the fade must still be for the copy over it: alpha 0.65 keeps full ivory text at AA 4.5:1 even over a
 * white pixel. A pick whose plateau is lighter than that has its dark zone end where the fade drops 0.05 below it. */
const DARK_ZONE_ALPHA = 0.65;
const DARK_ZONE_PLATEAU_SLACK = 0.05;
const PCT_PLACES = 10;

/**
 * Where a side scrim's dark zone ends, in percent of the hero width, so the copy can keep inside it (hero-fit, Brad
 * 1 Dec 2026): with the text on the left, the share from the left edge to where the fade first drops under the
 * dark-zone alpha; with the text on the right (the alpha rising to the right edge), where it last rises over it.
 * Null for an even or bottom scrim, which is as dark everywhere behind the copy.
 */
export function scrimDarkZonePct(scrim: HeroScrim): number | null {
  if (scrim.kind !== 'side' || scrim.stops.length < 2) return null;
  const stops = scrim.stops;
  const plateau = Math.max(...stops.map(([alpha]) => alpha));
  const threshold = Math.min(DARK_ZONE_ALPHA, plateau - DARK_ZONE_PLATEAU_SLACK);
  const onRight = textOnRight(scrim);
  const ordered = onRight ? [...stops].reverse() : stops;
  for (let i = 1; i < ordered.length; i++) {
    const [a0, x0] = ordered[i - 1];
    const [a1, x1] = ordered[i];
    if (a1 >= threshold) continue;
    const at = a0 === a1 ? x0 : x0 + ((x1 - x0) * (a0 - threshold)) / (a0 - a1);
    // Rounded towards the dark side, so the rounding never lets the copy past the edge.
    return (onRight ? Math.ceil(at * PCT_PLACES) : Math.floor(at * PCT_PLACES)) / PCT_PLACES;
  }
  return onRight ? 0 : 100;
}

/** True when a side scrim is darkest on the right (the SAOC inner hero's copy column from 52%). */
export function textOnRight(scrim: HeroScrim): boolean {
  return scrim.kind === 'side' && scrim.stops[0][0] < scrim.stops[scrim.stops.length - 1][0];
}

/**
 * `--hs-dark-d`, the desktop dark zone (scrimDarkZonePct) as a bare number of percent, read by the copy caps in
 * globals.css and nos-structure.css. Over several slides it is the tightest, so the copy never reflows as they turn.
 * Absent when any slide has no side fade.
 */
export function darkZoneVar(zones: readonly (number | null)[], onRight = false): Record<string, string> {
  if (zones.length === 0 || zones.some((zone) => zone === null)) return {};
  const numbers = zones.filter((zone): zone is number => zone !== null);
  return { '--hs-dark-d': String(onRight ? Math.max(...numbers) : Math.min(...numbers)) };
}
