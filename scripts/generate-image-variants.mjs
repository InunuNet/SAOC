#!/usr/bin/env node
// Pre-generates the WebP (and, for hero sources, AVIF) srcset candidates lib/image-loader.ts points at. Runs before
// `next build` (see the build script); output lands in public/images/_opt (gitignored).
// Fails the build on any error: a missing variant would 404 a hero image.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import os, { availableParallelism } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';

import { referencedHeroSources } from './lib/referenced-hero-sources.mjs';

const run = promisify(execFile);

const SOURCE_ROOT = 'public/images';
const OUTPUT_ROOT = path.join(SOURCE_ROOT, '_opt');
const RASTER_EXTENSION = /\.(jpe?g|png)$/i;
const WEBP_QUALITY = 75;
// The home hero's static fallback (lib/data/heroImages.ts) also gets a q88 set, which the loader serves for quality={88} (rHB).
const HERO_VARIANT_NAME_QUALITY = 88;
// The hero WebP encoding quality (goldens/lcp-measure.md call 3: WebP 72 for the hero set). The files keep the -q88
// name above: it is the hero set's key (the loader and the call sites ask for quality 88), not the encoding quality.
const HERO_WEBP_QUALITY = 72;
// Hero variants wider than STANDARD_MAX_WIDTH keep the q88 file name (the loader and the call sites ask for
// quality 88) but are encoded at this lower quality: at 2.5k-7k px the q88 files weighed 1-5 MB. Dimensions are
// untouched (a hero is never served narrower than box x device pixel ratio), only bytes drop.
const HERO_LARGE_WEBP_QUALITY = 78;
const HERO_SOURCES = new Set(['orchid-violet.jpg', 'orchid-pink.jpg', 'orchid-dark.jpg', 'orchid-purple.jpg', 'orchid-yellow.jpg', 'orchid-pink-about.jpg', 'nos-hero-S3a.jpg', 'nos-hero-S3b.jpg', 'nos-hero-S2a.jpg', 'nos-hero-S2c.jpg', 'nos-hero-S1b.jpg', 'nos-hero-H4a.jpg', 'nos-hero-H4b.jpg', 'nos-hero-D1.jpg', 'nos-hero-PK1.jpg', 'nos-hero-PK3.jpg', 'nos-hero-Y1.jpg'].map((name) => path.join(SOURCE_ROOT, name)));
for (const name of [
  'hero-home-1-zygopetalum-hendrik.jpg',
  'hero-home-2-purple-phalaenopsis.jpg',
  'hero-home-3-colmanara-hendrik.jpg',
  'hero-home-4-paphiopedilum-yellow.jpg',
  'hero-home-5-dendrobium-hendrik.jpg',
  'hero-home-6-paphiopedilum-rust.jpg',
  'hero-home-7-phalaenopsis-pink.jpg',
  'hero-home-8-yellow-oncidium.jpg',
  'hero-nos-hub-cattleya-white.jpg',
  'hero-nos-about-colmanara-hendrik.jpg',
  'hero-nos-programme-dendrobium-hendrik.jpg',
  'hero-nos-conferences-purple-phalaenopsis.jpg',
  'hero-nos-workshops-cattleya-apricot-hendrik.jpg',
  'hero-nos-plan-paphiopedilum-yellow-wide.jpg',
  'hero-nos-faq-pink-phalaenopsis.jpg',
  'hero-nos-expect-zygopetalum-hendrik.jpg',
  'hero-nos-symposium-paphiopedilum-rust.jpg',
  'hero-nos-wosa-habenaria-hendrik.jpg',
  'hero-saoc-judging-colmanara-hendrik.jpg',
  'hero-saoc-events-habenaria-hendrik.jpg',
  'hero-saoc-sponsors-cattleya-white-wide.jpg',
  'hero-saoc-event-yellow-oncidium.jpg',
]) HERO_SOURCES.add(path.join(SOURCE_ROOT, 'heroes', name));
// The Hero Studio photographs (scripts/build-hero-settings.mjs) are hero sources too, found by their prefix.
for (const name of await readdir(path.join(SOURCE_ROOT, 'heroes'))) {
  if (name.startsWith('hero-studio-') && name.endsWith('.jpg')) HERO_SOURCES.add(path.join(SOURCE_ROOT, 'heroes', name));
}
// Hero sources also get an AVIF set (same widths, same -q88 name, .avif extension), served first by
// components/ui/HeroPicture.tsx with the WebP set as fallback. AVIF q55 is far smaller than the hero WebP.
const HERO_AVIF_QUALITY = 55;
// AVIF effort 3, not sharp's default 4: on the 2-vCPU App Hosting builder effort 4 pushed the 18 Nov release past Cloud
// Build's 60-minute limit. Measured on 15 hero encodes: effort 3 is 3.8x faster, 0.6% larger, 0.24 dB lower PSNR.
const HERO_AVIF_EFFORT = 3;
// Every image keeps this cap (lib/image-loader.ts). Only the full-bleed hero photographs in
// lib/hero-source-widths.json go above it, under the -q88 name (encoded at q78), up to their own native width and never beyond.
const STANDARD_MAX_WIDTH = 2048;

const { deviceSizes, imageSizes, heroMaxWidth } = JSON.parse(await readFile('lib/image-widths.json', 'utf8'));
const ALL_WIDTHS = [...new Set([...deviceSizes, ...imageSizes])].sort((a, b) => a - b);
const WIDTHS = ALL_WIDTHS.filter((width) => width <= STANDARD_MAX_WIDTH);
const NATIVE_WIDTHS = JSON.parse(await readFile('lib/hero-source-widths.json', 'utf8'));
// Only hero sources the site code mentions get the large q88 WebP and AVIF set (scripts/lib/referenced-hero-sources.mjs).
const { live: LIVE_HERO_SOURCES, smallBox: SMALL_BOX_HERO_SOURCES, standardOnly: STANDARD_ONLY_HERO_SOURCES } = await referencedHeroSources(process.cwd(), NATIVE_WIDTHS);
// A standard-only source (the legacy fallback maps, lib/hero-standard-only-sources.json) keeps its q88 WebP and AVIF at the
// standard widths so the fallback still renders, with no large widths.
const hasHeroSet = (key) => LIVE_HERO_SOURCES.has(key) || STANDARD_ONLY_HERO_SOURCES.has(key);
// Hero cuts and flips (lib/hero-derived-sources.json): each entry is a rect of an original, optionally mirrored with
// `.flop()`, emitted as variants of /images/<name>.jpg. No cut JPEG is committed and no CSS transform flips anything.
const DERIVED_MANIFEST = 'lib/hero-derived-sources.json';
const DERIVED_SOURCES = JSON.parse(await readFile(DERIVED_MANIFEST, 'utf8'));

/** The widths a source gets: the standard set, plus the large set and its native width for a full-bleed hero source. */
function widthsFor(source) {
  const key = source.slice('public'.length);
  const native = NATIVE_WIDTHS[key];
  if (native === undefined || !LIVE_HERO_SOURCES.has(key)) return WIDTHS.map((width) => [width, false]);
  // The largest hero variant is the native width, capped at heroMaxWidth: lib/image-loader.ts allowedWidths must list
  // exactly these (a tablet- or phone-only source is capped at STANDARD_MAX_WIDTH). A width is "large" (q88 name only) when it is not a standard width (above the cap, or a native
  // width such as 1986, 1600 or 1231 that lib/image-loader.ts advertises in the srcset).
  const top = Math.min(native, SMALL_BOX_HERO_SOURCES.has(key) ? STANDARD_MAX_WIDTH : heroMaxWidth);
  const large = [...new Set([...ALL_WIDTHS.filter((width) => width <= top), top])];
  return [...WIDTHS.map((width) => [width, false]), ...large.filter((width) => !WIDTHS.includes(width)).map((width) => [width, true])];
}

/** Variants for one width: q75 up to the cap, plus the -q88 name for a hero source (encoded at q78 above the cap). */
function encodingsFor(isHero, isLarge, isStudio) {
  const encodings = [];
  // Nothing requests the plain q75 file of a Hero Studio photograph: StudioHeroPicture only asks for the q88 names.
  if (!isLarge && !isStudio) encodings.push(['', 'webp', { quality: WEBP_QUALITY }]);
  if (isHero) {
    const quality = isLarge ? HERO_LARGE_WEBP_QUALITY : HERO_WEBP_QUALITY;
    encodings.push([`-q${HERO_VARIANT_NAME_QUALITY}`, 'webp', { quality, smartSubsample: true }]);
    encodings.push([`-q${HERO_VARIANT_NAME_QUALITY}`, 'avif', { quality: HERO_AVIF_QUALITY, effort: HERO_AVIF_EFFORT }]);
  }
  return encodings;
}

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (full === OUTPUT_ROOT) continue;
    if (entry.isDirectory()) yield* walk(full);
    else if (RASTER_EXTENSION.test(entry.name)) yield full;
  }
}

// An output is fresh only if it is newer than its source AND was written with the encode options in force now. The
// options are recorded per output in this manifest: the -q88 name is a key, not a quality, so a quality change must
// invalidate by options, never by the name or the mtime alone. A file with no manifest entry counts as stale.
// Invariant, across a crash at any point: an entry is present only if its file holds exactly what that hash encodes
// (an entry may be missing, never wrong). So a stale output's entry is dropped on disk BEFORE its file is replaced, a
// file is written to a temp name, fsynced and renamed into place, and its entry is added only after the rename and
// after the directory holding it is fsynced. The manifest itself is replaced atomically (temp, fsync, rename, fsync).
//
// Lock: one generator at a time per _opt. The lock records {pid, startedAt, host, token}. It is stale when it is older
// than LOCK_STALE_MS, or, on this host, when its pid is dead or its process started after the lock was written (the
// pid was reused; read from `ps -o lstart=`, and skipped where ps is unavailable, leaving the LOCK_STALE_MS fallback).
const OPTIONS_MANIFEST = path.join(OUTPUT_ROOT, '.encode-options.json');
const LOCK_FILE = path.join(OUTPUT_ROOT, '.generate.lock');
const LOCK_STALE_MS = 30 * 60 * 1000;
const MANIFEST_FLUSH_EVERY = 100;
const GENERATED_EXTENSION = /\.(webp|avif)$/;
const LOCK_TOKEN_BYTES = 8;
const configuredConcurrency = process.env.IMAGE_VARIANT_CONCURRENCY;
if (configuredConcurrency !== undefined && (!/^[1-9]\d*$/.test(configuredConcurrency) || !Number.isSafeInteger(Number(configuredConcurrency)))) {
  throw new Error(`invalid IMAGE_VARIANT_CONCURRENCY: ${configuredConcurrency}`);
}
const concurrency = configuredConcurrency === undefined ? Math.max(1, availableParallelism()) : Number(configuredConcurrency);
// Each worker encodes independently, so keep sharp from starting another CPU pool per job.
if (concurrency > 1) sharp.concurrency(1);

async function readOptionsManifest() {
  try {
    return JSON.parse(await readFile(OPTIONS_MANIFEST, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

/** Forces a file or a directory to disk; a rename is only durable once the directory holding it is synced too. */
async function fsyncPath(target) {
  const handle = await open(target, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Writes a file and fsyncs it before it is renamed into place. */
async function writeDurable(file, content) {
  const handle = await open(file, 'w');
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replaces the manifest atomically and durably: a reader (or a crash) sees the old file or the new one, never half. */
async function writeOptionsManifest(entries) {
  const temp = `${OPTIONS_MANIFEST}.tmp-${process.pid}`;
  await writeDurable(temp, `${JSON.stringify(entries)}\n`);
  await rename(temp, OPTIONS_MANIFEST);
  await fsyncPath(OUTPUT_ROOT);
}

function optionsHash(format, options) {
  return createHash('sha256').update(JSON.stringify([format, options])).digest('hex').slice(0, 16);
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** When the process started, in ms, or null where `ps` cannot say. */
async function processStartMs(pid) {
  try {
    const { stdout } = await run('ps', ['-o', 'lstart=', '-p', String(pid)]);
    const started = Date.parse(stdout.trim());
    return Number.isNaN(started) ? null : started;
  } catch {
    return null;
  }
}

/** The lock as {data, mtimeMs} (data is null when unparseable), or null when there is none. */
async function readLock() {
  try {
    const [raw, { mtimeMs }] = await Promise.all([readFile(LOCK_FILE, 'utf8'), stat(LOCK_FILE)]);
    try {
      return { data: JSON.parse(raw), mtimeMs };
    } catch {
      return { data: null, mtimeMs };
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function lockIsStale({ data, mtimeMs }) {
  // An unparseable lock is somebody mid-write or a corrupt file: stale only once it is older than the timeout.
  if (data === null) return Date.now() - mtimeMs > LOCK_STALE_MS;
  if (Date.now() - data.startedAt > LOCK_STALE_MS) return true;
  if (data.host !== os.hostname()) return false;
  if (!processIsAlive(data.pid)) return true;
  const started = await processStartMs(data.pid);
  return started !== null && started > data.startedAt;
}

let lockToken = null;

/**
 * One generator at a time per _opt: two runs with different options would leave a hash beside the wrong file. The lock
 * is written whole under a temp name and hard-linked into place (atomic, fails if held). A stale lock is replaced by
 * renaming a fresh one over it, then read back: only the process whose token is in the file continues.
 */
async function acquireLock() {
  await mkdir(OUTPUT_ROOT, { recursive: true });
  const token = randomBytes(LOCK_TOKEN_BYTES).toString('hex');
  const temp = `${LOCK_FILE}.tmp-${process.pid}`;
  const held = () => new Error(`image variant generation already running (lock ${LOCK_FILE})`);
  await writeDurable(temp, JSON.stringify({ pid: process.pid, startedAt: Date.now(), host: os.hostname(), token }));
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await link(temp, LOCK_FILE);
        lockToken = token;
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const seen = await readLock();
      if (seen === null) continue;
      if (!(await lockIsStale(seen))) throw held();
      const again = await readLock();
      if (again === null || JSON.stringify(again.data) !== JSON.stringify(seen.data)) throw held();
      await rename(temp, LOCK_FILE);
      if ((await readLock())?.data?.token !== token) throw held();
      lockToken = token;
      return;
    }
    throw new Error(`could not take the image variant lock ${LOCK_FILE}`);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Removes the lock only if it is still ours. */
async function releaseLock() {
  if ((await readLock())?.data?.token === lockToken) await rm(LOCK_FILE, { force: true });
}

const claimed = new Map();
const jobs = [];

/** Queues every variant of one image; `pipeline(width)` returns the sharp pipeline sized to that width. */
const STUDIO_SOURCE = /^(heroes\/)?hero-studio-[^/]+\.jpg$/;

async function collectVariants(source, relative, isHero, mtimeMs, pipeline) {
  await mkdir(path.dirname(path.join(OUTPUT_ROOT, relative)), { recursive: true });
  for (const [width, isLarge] of widthsFor(source)) for (const [suffix, format, options] of encodingsFor(isHero, isLarge, STUDIO_SOURCE.test(relative))) {
    const output = path.join(OUTPUT_ROOT, `${relative}-${width}${suffix}.${format}`);
    const key = output.toLowerCase();
    if (claimed.has(key)) {
      throw new Error(`image variant collision: ${source} and ${claimed.get(key)} -> ${output}`);
    }
    claimed.set(key, source);
    jobs.push({ output, format, options, width, mtimeMs, pipeline, hash: optionsHash(format, options) });
  }
}

async function isFresh(job, entries) {
  if (entries[job.output] !== job.hash) return false;
  try {
    return (await stat(job.output)).mtimeMs >= job.mtimeMs;
  } catch {
    return false;
  }
}

async function collectSources() {
  for await (const source of walk(SOURCE_ROOT)) {
    // Source extension stays in the output name so a.jpg and a.png never collide.
    const relative = path
      .relative(SOURCE_ROOT, source)
      .replace(/\.[^.]+$/, (ext) => ext.toLowerCase());
    const { mtimeMs } = await stat(source);
    await collectVariants(source, relative, HERO_SOURCES.has(source) && hasHeroSet(`/images/${relative}`), mtimeMs, (width) =>
      sharp(source).resize({ width, withoutEnlargement: true }));
  }
}

/** The rect (and flip) of one manifest entry as raw pixels, decoded once and resized per width. */
async function cutOf(entry) {
  const { x0, y0, x1, y1 } = entry.rect;
  const { width: sourceWidth, height: sourceHeight } = await sharp(entry.from).metadata();
  if (!(x0 >= 0 && y0 >= 0 && x1 > x0 && y1 > y0 && x1 <= sourceWidth && y1 <= sourceHeight)) {
    throw new Error(`${entry.name}: rect ${x0},${y0}-${x1},${y1} is outside ${entry.from} (${sourceWidth}x${sourceHeight})`);
  }
  let cut = sharp(entry.from).extract({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 });
  if (entry.flip) cut = cut.flop();
  return cut.raw().toBuffer({ resolveWithObject: true });
}

async function collectDerivedSources() {
  const manifestMtimeMs = (await stat(DERIVED_MANIFEST)).mtimeMs;
  for (const entry of DERIVED_SOURCES) {
    const relative = `${entry.name}.jpg`;
    if (!hasHeroSet(`/images/${relative}`)) continue; // a cut nothing shows needs no files
    const width = entry.rect.x1 - entry.rect.x0;
    if (NATIVE_WIDTHS[`/images/${relative}`] !== width) {
      throw new Error(`${entry.name}: lib/hero-source-widths.json must list /images/${relative} at ${width}`);
    }
    const mtimeMs = Math.max(manifestMtimeMs, (await stat(entry.from)).mtimeMs);
    let cut = null;
    await collectVariants(path.join(SOURCE_ROOT, relative), relative, true, mtimeMs, async (outputWidth) => {
      // Memoise the promise, not the result: concurrent workers would otherwise each decode the same multi-MB cut.
      cut ??= cutOf(entry);
      const { data, info } = await cut;
      return sharp(data, { raw: info }).resize({ width: outputWidth, withoutEnlargement: true });
    });
  }
}

/** Every file under _opt that no current source and options produce (a deleted source, a removed derived name, a temp). */
async function orphanFiles(dir = OUTPUT_ROOT) {
  const orphans = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) orphans.push(...await orphanFiles(full));
    else if (!claimed.has(full.toLowerCase()) && (GENERATED_EXTENSION.test(entry.name) || entry.name.includes('.tmp-'))) {
      orphans.push(full);
    }
  }
  return orphans;
}

/**
 * Deletes the orphans, never anything that resolves outside _opt, and nothing at all when _opt is itself a symlink
 * (its target is not ours to prune). Returns how many files were removed.
 */
async function pruneOrphans() {
  if ((await lstat(OUTPUT_ROOT)).isSymbolicLink()) {
    console.warn(`${OUTPUT_ROOT} is a symlink: not pruning orphans`);
    return 0;
  }
  const rootReal = await realpath(OUTPUT_ROOT);
  const orphans = await orphanFiles();
  for (const orphan of orphans) {
    const parentReal = await realpath(path.dirname(orphan));
    if (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${path.sep}`)) {
      throw new Error(`refusing to prune outside ${OUTPUT_ROOT}: ${orphan}`);
    }
    await rm(path.join(parentReal, path.basename(orphan)));
  }
  return orphans.length;
}

async function generate() {
  await collectSources();
  await collectDerivedSources();
  const entries = await readOptionsManifest();
  const stale = [];
  for (const job of jobs) if (!(await isFresh(job, entries))) stale.push(job);
  // Invalidate before overwriting: from here a crash can only leave a stale file with no entry.
  for (const job of stale) delete entries[job.output];
  if (stale.length > 0) await writeOptionsManifest(entries);
  const touchedDirs = new Set();
  /** Syncs the directories whose renames the manifest is about to vouch for, then writes the manifest. */
  async function flush() {
    for (const dir of touchedDirs) await fsyncPath(dir);
    touchedDirs.clear();
    await writeOptionsManifest(entries);
  }
  let sinceFlush = 0;
  let nextJob = 0;
  let firstError = null;
  let commit = Promise.resolve();
  async function worker() {
    while (firstError === null && nextJob < stale.length) {
      const job = stale[nextJob++];
      try {
        const temp = `${job.output}.tmp-${process.pid}.${job.format}`;
        await (await job.pipeline(job.width))[job.format](job.options).toFile(temp);
        await fsyncPath(temp);
        const previous = commit;
        let release;
        commit = new Promise((resolve) => { release = resolve; });
        await previous;
        try {
          await rename(temp, job.output);
          touchedDirs.add(path.dirname(job.output));
          entries[job.output] = job.hash;
          sinceFlush += 1;
          if (sinceFlush >= MANIFEST_FLUSH_EVERY) {
            await flush();
            sinceFlush = 0;
          }
        } finally {
          release();
        }
      } catch (error) {
        firstError ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, stale.length) }, () => worker()));
  if (firstError !== null) throw firstError;
  const kept = Object.fromEntries(jobs.map((job) => [job.output, entries[job.output]]));
  for (const key of Object.keys(entries)) delete entries[key];
  Object.assign(entries, kept);
  await flush();
  // Prune only after the manifest is durable: if the write above threw, nothing has been deleted.
  const pruned = await pruneOrphans();
  console.log(`image variants: ${stale.length} generated, ${jobs.length - stale.length} up to date, ${pruned} orphans pruned, concurrency ${concurrency}`);
}

await acquireLock();
try {
  await generate();
} finally {
  await releaseLock();
}
