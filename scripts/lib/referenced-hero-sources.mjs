// Which hero sources the site actually uses. A hero source (lib/hero-source-widths.json) gets the large
// q88 WebP and AVIF set only when its /images/... path appears in live code or data. Three groups:
//   live          mentioned by a live component or page (or by hero-settings.ts): full large set;
//   standardOnly  mentioned only by the legacy fallback maps, which a Hero Studio pick overrides on every route
//                 (the fallback still renders if reached, from the standard widths);
//   neither       no hero files at all.
// The manifests that list every source and the credits table are skipped: they mention photographs the
// site never shows (the Hero Studio's unused pool, the uncut originals behind a cut).
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const SCANNED_DIRS = ['app', 'components', 'lib'];
const SCANNED_EXTENSION = /\.(tsx?|mts|mjs|css|json)$/;
const SKIPPED_DIRS = new Set(['node_modules', '.next', '_opt']);
// The legacy fallback maps: a route's Hero Studio pick (lib/data/hero-settings.ts) takes precedence over each.
const LEGACY_FALLBACK_FILES = new Set([
  'lib/data/saoc-hero-photos.ts',
  'components/nos/hero-photos.ts',
  'lib/data/home-hero-slides.ts',
  'lib/data/heroImages.ts',
]);
// Files that list sources without using them.
const SKIPPED_FILES = new Set([
  'lib/hero-source-widths.json',
  'lib/hero-studio-sources.json',
  'lib/hero-derived-sources.json',
  'lib/hero-standard-only-sources.json',
  'lib/hero-small-box-sources.json',
  'lib/data/photo-credits.ts',
]);

async function* walk(root, dir) {
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* walk(root, relative);
    } else if (SCANNED_EXTENSION.test(entry.name) && !SKIPPED_FILES.has(relative)) {
      yield relative;
    }
  }
}

const HERO_SETTINGS_FILE = 'lib/data/hero-settings.ts';
const DESKTOP_SRC = /desktop: \{\s+src: '([^']+)'/g;

/**
 * Hero sources (keys of lib/hero-source-widths.json, e.g. "/images/heroes/x.jpg") by how the site uses them:
 *   live          mentioned by live code or data;
 *   smallBox      live, but only as a tablet or phone pick in hero-settings.ts. Those boxes are under 1024 CSS px,
 *                 so 2048 device px is the most they need (no large widths);
 *   standardOnly  mentioned only by the legacy fallback maps.
 * `live` includes `smallBox`.
 */
export async function referencedHeroSources(root, sourceWidths) {
  const live = [];
  const legacy = [];
  let settings = '';
  for (const dir of SCANNED_DIRS) {
    for await (const file of walk(root, dir)) {
      const text = await readFile(path.join(root, file), 'utf8');
      if (file === HERO_SETTINGS_FILE) settings = text;
      (LEGACY_FALLBACK_FILES.has(file) ? legacy : live).push(text);
    }
  }
  const liveText = live.join('\n');
  const legacyText = legacy.join('\n');
  const outsideSettings = liveText.replace(settings, '');
  const desktopPicks = new Set([...settings.matchAll(DESKTOP_SRC)].map((match) => match[1]));
  const keys = Object.keys(sourceWidths);
  const liveSet = new Set(keys.filter((source) => liveText.includes(source)));
  const standardOnly = new Set(keys.filter((source) => !liveSet.has(source) && legacyText.includes(source)));
  const smallBox = new Set(
    [...liveSet].filter((source) => !desktopPicks.has(source) && !outsideSettings.includes(source)),
  );
  return { live: liveSet, smallBox, standardOnly };
}
