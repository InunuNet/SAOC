// =============================================================
// SAOC - scripts/build-hero-settings.mjs
// Turns the approved Hero Studio picks into site data (mission studio-heroes, Brad 1 Dec 2026).
//
//   node scripts/build-hero-settings.mjs --renders <dir> --studio-img <dir>   regenerate everything from
//       the studio's per-page settingsJson() exports (<dir>/<page-id>.json) and its img/ folder;
//   ... --page about,vendors   only those pages' exports (<id>.json in --renders) replace their committed picks;
//       the other pages are kept as they are. Without --page every export in the folder is read and the committed
//       picks are replaced by them. Either way the run prints the pages and sizes whose pick changed.
//   node scripts/build-hero-settings.mjs                                      re-emit lib/data/hero-settings.ts
//       from the committed picks (scripts/data/hero-studio-picks.json) with no image work.
//
// Writes:
//   scripts/data/hero-studio-picks.json   the trimmed exports this script reads (the committed input);
//   lib/data/hero-settings.ts             per page and per size: source, object-position, height, scrim;
//   lib/hero-studio-sources.json          pixel size of every new original (for `sizes`);
//   lib/hero-derived-sources.json         + one entry per baked flip and per pre-cropped zoom;
//   lib/hero-source-widths.json           + every new source and derived cut;
//   lib/data/photo-credits.ts             + the Unsplash credit of every new photograph;
//   public/images/heroes/hero-studio-<code>.jpg   the studio's file, byte for byte.
// The site never zooms or flips with CSS: a flip is a baked file, a zoom is a derived file cut to the exact
// frame the studio showed, so object-position 50% 50% on it is exact. Run it once per studio change.
// =============================================================

import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

const ROOT = path.resolve(import.meta.dirname, '..');
const PICKS_FILE = 'scripts/data/hero-studio-picks.json';
const SETTINGS_FILE = 'lib/data/hero-settings.ts';
const SOURCES_FILE = 'lib/hero-studio-sources.json';
const DERIVED_FILE = 'lib/hero-derived-sources.json';
const WIDTHS_FILE = 'lib/hero-source-widths.json';
const CREDITS_FILE = 'lib/data/photo-credits.ts';
const HERO_DIR = 'public/images/heroes';
const NEW_PREFIX = 'hero-studio-';
const SIZES = ['desktop', 'tablet', 'phone'];
// A new original is served up to this width (lib/image-loader.ts STANDARD_MAX_WIDTH): the studio files are 2880px
// on the long side, and a variant set to 2880 for 96 photographs would not build inside Cloud Build's 60 minutes.
const NEW_ORIGINAL_MAX_WIDTH = 2048;
// The device pixel ratio a hero must still look sharp at. A source whose served width is below this times the
// rendered box width is reported, and an uncut original is served wider than NEW_ORIGINAL_MAX_WIDTH up to what the
// 2x box needs (never beyond its own native width).
const TARGET_DENSITY = 2;
const COVER_TOLERANCE_PX = 0.8;
const UNSPLASH_LICENCE = 'Unsplash Licence';
const UNSPLASH_LICENCE_URL = 'https://unsplash.com/license';
const UNSPLASH_ID = /, ([A-Za-z0-9_-]{11})\)$/;
const CREDIT_AUTHOR = /^Photo by (.+) on Unsplash$/;

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? null : process.argv[at + 1];
}

async function readJson(file) {
  return JSON.parse(await readFile(path.join(ROOT, file), 'utf8'));
}

/** The fields of one studio export the site needs, nothing else. */
function trimFrame(frame) {
  const { settings, render } = frame;
  return {
    photo: settings.photo,
    file: frame.file,
    flipFile: frame.flipFile,
    credit: frame.credit,
    zoom: settings.zoom,
    fadeStyle: settings.fadeStyle,
    vStartPx: settings.vStartPx,
    heightPx: settings.heightPx,
    heroPx: render.heroPx,
    align: render.copy.align,
    image: render.image,
    scrimStops: render.scrimStops,
    scrim: render.scrim,
    fade: render.fade,
  };
}

const NOS_SLIDE_ID = /^hub-([2-8])$/;
const GHOST_TINT_MAX = 0.3;
const ACCENT_GLOW_MAX = 0.6;

/**
 * The page-level fields beyond site, route and carouselSlide: `nosSlide` on the NOS hub's extra slides
 * (page ids hub-2 to hub-8; the hub itself is slide 1), and `ghostTint` (0 to 0.30) only when the studio
 * export sets it, so a page whose tint was never touched keeps the site default and its data does not change.
 */
function slideFields(id, ghostTint, accentGlow) {
  const fields = {};
  const nos = NOS_SLIDE_ID.exec(id);
  if (nos) fields.nosSlide = Number(nos[1]);
  if (ghostTint !== undefined && ghostTint !== null) {
    if (typeof ghostTint !== 'number' || ghostTint < 0 || ghostTint > GHOST_TINT_MAX) {
      throw new Error(`${id}: ghostTint ${ghostTint} is not a number from 0 to ${GHOST_TINT_MAX}`);
    }
    fields.ghostTint = ghostTint;
  }
  if (accentGlow !== undefined && accentGlow !== null) {
    if (typeof accentGlow !== 'number' || accentGlow < 0 || accentGlow > ACCENT_GLOW_MAX) {
      throw new Error(`${id}: accentGlow ${accentGlow} is not a number from 0 to ${ACCENT_GLOW_MAX}`);
    }
    fields.accentGlow = accentGlow;
  }
  return fields;
}

async function picksFromRenders(dir, only) {
  const picks = {};
  const files = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  const wanted = only ? only.map((id) => `${id}.json`) : files;
  const missing = wanted.filter((name) => !files.includes(name));
  if (missing.length > 0) throw new Error(`no export in ${dir} for: ${missing.join(', ')}`);
  for (const file of wanted) {
    const data = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
    const { id, site, route } = data.page;
    if (id === 'tickets') throw new Error('tickets is not approved and must not be exported');
    picks[id] = {
      site,
      route,
      carouselSlide: /^saoc-home-(\d)$/.test(id) ? Number(id.slice(-1)) : null,
      ...slideFields(id, data.ghostTint, data.accentGlow),
      desktop: trimFrame(data.frames.desktop),
      tablet: trimFrame(data.frames.tablet),
      phone: trimFrame(data.frames.phone),
    };
  }
  return picks;
}

const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;

function scrimOf(frame) {
  const { fadeStyle, scrimStops, scrim } = frame;
  if (fadeStyle === 'side') {
    if (!scrimStops) throw new Error(`side scrim without stops (${frame.photo})`);
    return { kind: 'side', stops: scrimStops.map(([alpha, at]) => [alpha, round(at, 2)]) };
  }
  const rows = [...scrim.matchAll(/rgb\(\d+ \d+ \d+ \/ ([\d.]+)\)( (-?[\d.]+)px)?/g)];
  if (fadeStyle === 'even') {
    if (rows.length !== 1) throw new Error(`even scrim is not one colour (${frame.photo}): ${scrim}`);
    return { kind: 'even', alpha: Number(rows[0][1]) };
  }
  if (fadeStyle !== 'bottom') throw new Error(`unknown fade style ${fadeStyle}`);
  const plateauAt = frame.fade.plateauFromPx;
  const stops = rows.map((row) => [Number(row[1]), round(Number(row[3]) - plateauAt, 1)]);
  return { kind: 'bottom', stops, plateauFromTextTopPx: frame.vStartPx };
}

function sourceCode(frame) {
  return frame.photo;
}

function isNewFile(frame) {
  return frame.file.startsWith('(new file');
}

function originalPath(frame) {
  return isNewFile(frame) ? `/images/heroes/${NEW_PREFIX}${sourceCode(frame)}.jpg` : frame.file;
}

function coverage(frame) {
  const { widthPx, heightPx, leftPx, topPx } = frame.image;
  const [width, height] = frame.heroPx;
  return (
    leftPx <= COVER_TOLERANCE_PX &&
    topPx <= COVER_TOLERANCE_PX &&
    leftPx + widthPx >= width - COVER_TOLERANCE_PX &&
    topPx + heightPx >= height - COVER_TOLERANCE_PX
  );
}

/** The frame's rect on the displayed image as fractions, then on the stored file (mirrored when it is flipped). */
function cutRect(frame, size) {
  const { widthPx, heightPx, leftPx, topPx } = frame.image;
  const [width, height] = frame.heroPx;
  const clamp = (value) => Math.min(1, Math.max(0, value));
  const fx0 = clamp(-leftPx / widthPx);
  const fx1 = clamp((width - leftPx) / widthPx);
  const fy0 = clamp(-topPx / heightPx);
  const fy1 = clamp((height - topPx) / heightPx);
  const [sx0, sx1] = frame.flipFile ? [1 - fx1, 1 - fx0] : [fx0, fx1];
  return {
    fractions: [sx0, fy0, sx1, fy1],
    sizeKey: size,
  };
}

/** Records a frame whose served width is below TARGET_DENSITY times its rendered box width. */
function noteDensity(list, label, servedWidth, boxWidth) {
  if (servedWidth < Math.round(TARGET_DENSITY * boxWidth)) {
    list.push(`${label}: ${servedWidth}px for a ${Math.round(boxWidth)}px box (${round(servedWidth / boxWidth, 2)}x)`);
  }
}

function reportWarnings(title, lines) {
  if (lines.length === 0) return;
  process.stderr.write(`warning: ${title} (${lines.length}):\n  ${lines.join('\n  ')}\n`);
}

/** Prints which pages and sizes differ between two sets of picks (the studio's change, as the site sees it). */
function reportChanges(before, after) {
  const lines = [];
  for (const id of Object.keys(after).sort()) {
    if (!before[id]) {
      lines.push(`${id}: new page`);
      continue;
    }
    const sizes = SIZES.filter((size) => JSON.stringify(before[id][size]) !== JSON.stringify(after[id][size]));
    const tint = before[id].ghostTint !== after[id].ghostTint ? ['button tint'] : [];
    const glow = before[id].accentGlow !== after[id].accentGlow ? ['word glow'] : [];
    const extra = [...tint, ...glow];
    if (sizes.length + extra.length > 0) lines.push(`${id}: ${[...sizes, ...extra].join(', ')}`);
  }
  for (const id of Object.keys(before).filter((name) => !after[name])) lines.push(`${id}: removed`);
  process.stdout.write(lines.length > 0 ? `changed:\n  ${lines.join('\n  ')}\n` : 'changed: nothing\n');
}

async function main() {
  const renders = arg('renders');
  const studioImg = arg('studio-img');
  const only = arg('page')?.split(',').map((id) => id.trim()).filter(Boolean) ?? null;
  if (only && !renders) throw new Error('--page needs --renders <dir> (the exports to take the page from)');
  if (renders) {
    await mkdir(path.join(ROOT, 'scripts/data'), { recursive: true });
    const before = await readJson(PICKS_FILE);
    const fresh = await picksFromRenders(renders, only);
    const merged = only ? { ...before, ...fresh } : fresh;
    await writeFile(path.join(ROOT, PICKS_FILE), `${JSON.stringify(merged)}\n`);
    reportChanges(before, merged);
  }
  const picks = await readJson(PICKS_FILE);
  const manifest = await readJson(DERIVED_FILE);
  const widths = await readJson(WIDTHS_FILE);
  const originals = {};
  const derivedByName = new Map(manifest.map((entry) => [entry.name, entry]));
  const credits = new Map();
  const settings = {};
  const uncutNeed = new Map();
  const soft = [];
  const stale = [];

  const dimsOf = async (src) => {
    const meta = await sharp(path.join(ROOT, 'public', src)).metadata();
    return [meta.width, meta.height];
  };

  for (const [id, page] of Object.entries(picks)) {
    settings[id] = { site: page.site, route: page.route, carouselSlide: page.carouselSlide };
    if (page.nosSlide !== undefined) settings[id].nosSlide = page.nosSlide;
    if (page.ghostTint !== undefined) settings[id].ghostTint = page.ghostTint;
    if (page.accentGlow !== undefined) settings[id].accentGlow = page.accentGlow;
    for (const size of SIZES) {
      const frame = page[size];
      const code = sourceCode(frame);
      const original = originalPath(frame);
      if (isNewFile(frame)) {
        if (studioImg) {
          await copyFile(path.join(studioImg, `${code}.jpg`), path.join(ROOT, 'public', original));
        }
        const credit = CREDIT_AUTHOR.exec(frame.credit ?? '');
        if (!credit) throw new Error(`${id} ${size}: no Unsplash credit for ${code}`);
        const photoId = UNSPLASH_ID.exec(frame.file)?.[1] ?? null;
        credits.set(original, {
          image: original,
          author: credit[1],
          licence: UNSPLASH_LICENCE,
          licenceUrl: UNSPLASH_LICENCE_URL,
          sourceUrl: photoId ? `https://unsplash.com/photos/${photoId}` : null,
          changed: true,
        });
      }
      const [sw, sh] = await dimsOf(original);
      originals[original] = [sw, sh];
      if (frame.heroPx[1] < frame.heightPx - COVER_TOLERANCE_PX) {
        stale.push(`${id} ${size}: rendered ${frame.heroPx[1]}px high, below the ${frame.heightPx}px frame`);
      }
      const covers = coverage(frame);
      const hasMask = frame.image.bottomMask !== null;
      if (!covers && !hasMask) throw new Error(`${id} ${size}: the photo does not cover the hero`);
      const needsCut = frame.zoom !== 100 || frame.image.objectPosition === null;
      let src = original;
      let position = frame.image.objectPosition;
      if (needsCut) {
        const { fractions } = cutRect(frame, size);
        const rect = {
          x0: Math.round(fractions[0] * sw),
          y0: Math.round(fractions[1] * sh),
          x1: Math.round(fractions[2] * sw),
          y1: Math.round(fractions[3] * sh),
        };
        const key = `${original}|${JSON.stringify(rect)}|${!!frame.flipFile}`;
        const hash = createHash('sha1').update(key).digest('hex').slice(0, 6);
        const name = `${NEW_PREFIX}${code}-cut-${hash}`;
        derivedByName.set(name, {
          name,
          from: `public${original}`,
          rect,
          flip: !!frame.flipFile,
        });
        widths[`/images/${name}.jpg`] = rect.x1 - rect.x0;
        noteDensity(soft, `${id} ${size}`, rect.x1 - rect.x0, frame.heroPx[0]);
        src = `/images/${name}.jpg`;
        position = '50% 50%';
      } else if (frame.flipFile) {
        const name = `${NEW_PREFIX}${code}-flip`;
        derivedByName.set(name, {
          name,
          from: `public${original}`,
          rect: { x0: 0, y0: 0, x1: sw, y1: sh },
          flip: true,
        });
        widths[`/images/${name}.jpg`] = sw;
        src = `/images/${name}.jpg`;
        noteDensity(soft, `${id} ${size}`, sw, frame.heroPx[0]);
      } else {
        const need = Math.ceil(TARGET_DENSITY * frame.heroPx[0]);
        uncutNeed.set(original, Math.max(uncutNeed.get(original) ?? 0, need));
        noteDensity(soft, `${id} ${size}`, Math.min(sw, need), frame.heroPx[0]);
      }
      if (position === null) throw new Error(`${id} ${size}: no object-position`);
      const out = {
        src,
        position,
        heightPx: frame.heightPx,
        align: frame.align === 'bottom' ? 'bottom' : 'centre',
        scrim: scrimOf(frame),
      };
      if (hasMask) {
        out.imageHeightPct = round(frame.image.heightPctOfHero, 2);
        out.imageMask = frame.image.bottomMask;
      }
      settings[id][size] = out;
    }
  }

  for (const original of Object.keys(originals).filter((name) => name.includes(`/${NEW_PREFIX}`))) {
    const native = originals[original][0];
    const served = Math.max(NEW_ORIGINAL_MAX_WIDTH, uncutNeed.get(original) ?? 0);
    widths[original] = Math.min(native, served);
  }
  reportWarnings('frame shorter than its minimum (stale export, re-export from the studio)', stale);
  reportWarnings(`served below ${TARGET_DENSITY}x of the rendered box`, soft);
  await writeFile(path.join(ROOT, SOURCES_FILE), `${JSON.stringify(originals, null, 2)}\n`);
  const sortedManifest = [...derivedByName.values()];
  await writeFile(path.join(ROOT, DERIVED_FILE), `${JSON.stringify(sortedManifest, null, 2)}\n`);
  await writeFile(path.join(ROOT, WIDTHS_FILE), `${JSON.stringify(widths, null, 2)}\n`);
  await writeSettings(settings);
  await writeCredits(credits);
  process.stdout.write(
    `pages ${Object.keys(settings).length}, originals ${Object.keys(originals).length}, ` +
      `derived ${sortedManifest.length}, credits ${credits.size}\n`,
  );
}

function tsValue(value, depth = 0) {
  const pad = '  '.repeat(depth + 1);
  const end = '  '.repeat(depth);
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === 'number')) return `[${value.join(', ')}]`;
    return `[\n${value.map((item) => `${pad}${tsValue(item, depth + 1)},`).join('\n')}\n${end}]`;
  }
  if (value && typeof value === 'object') {
    const rows = Object.entries(value).map(([key, item]) => {
      const name = /^[A-Za-z_$][\w$]*$/.test(key) ? key : `'${key}'`;
      return `${pad}${name}: ${tsValue(item, depth + 1)},`;
    });
    return `{\n${rows.join('\n')}\n${end}}`;
  }
  return typeof value === 'string' ? `'${value.replace(/'/g, "\\'")}'` : String(value);
}

async function writeSettings(settings) {
  const header = `// =============================================================
// SAOC - lib/data/hero-settings.ts
// GENERATED by scripts/build-hero-settings.mjs from the approved Hero Studio picks (scripts/data/hero-studio-picks.json).
// Do not edit by hand: change the pick in the studio and run the script again.
// Per page and per size (desktop 1024px and wider, tablet 768 to 1023px, phone below 768px): the source file,
// its object-position, the frame height the pick was made on, and the scrim. The site applies them as given; a
// flip or a zoom is already baked into \`src\` (lib/hero-derived-sources.json), never a CSS transform.
// =============================================================

import type { HeroSettingsMap } from '@/lib/hero-studio';

export const HERO_SETTINGS: HeroSettingsMap = ${tsValue(settings)};
`;
  await writeFile(path.join(ROOT, SETTINGS_FILE), header);
}

async function writeCredits(fresh) {
  const file = path.join(ROOT, CREDITS_FILE);
  const source = await readFile(file, 'utf8');
  const current = [...source.matchAll(/image: "([^"]+)"/g)].map((match) => match[1]);
  const rows = [...fresh.values()]
    .filter((credit) => !current.includes(credit.image))
    .sort((a, b) => a.image.localeCompare(b.image))
    .map(
      (credit) => `  {
    image: ${JSON.stringify(credit.image)},
    author: ${JSON.stringify(credit.author)},
    licence: ${JSON.stringify(credit.licence)},
    licenceUrl: ${JSON.stringify(credit.licenceUrl)},
    sourceUrl: ${JSON.stringify(credit.sourceUrl)},
    changed: true,
  },
`,
    );
  if (rows.length === 0) return;
  const close = source.lastIndexOf('];');
  await writeFile(file, `${source.slice(0, close)}${rows.join('')}${source.slice(close)}`);
}

await main();
