// Every character of the home hero h1 must have a glyph in both inline Crimson Hero faces.
//   pnpm exec tsx scripts/checks/hero-h1-subset-covers.mts
// Reads the h1 literal in components/home/Hero.tsx and the base64 WOFF2 faces in
// components/home/hero-h1-subset.generated.ts, parses each face's cmap and fails when a character is
// missing. A missing glyph paints in the fallback font until Crimson Pro loads, which brings back the
// mobile layout shift the subset removes. Fix: run scripts/build-crimson-hero-subset.py and commit.
// Runs inside `pnpm build`. Exit 0 covered, 1 a character is missing or a file cannot be read.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import fontkit from '@pdf-lib/fontkit';

import { extractHeroH1Text } from './hero-h1-text.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERO_TSX = resolve(ROOT, 'components/home/Hero.tsx');
const SUBSET_TS = resolve(ROOT, 'components/home/hero-h1-subset.generated.ts');
const DATA_URI = /url\(data:font\/woff2;base64,([A-Za-z0-9+/=]+)\)/g;
const EXPECTED_FACES = 2;
const REGENERATE = 'run scripts/build-crimson-hero-subset.py and commit the generated file';

function fail(message: string): never {
  process.stderr.write(`hero h1 subset: ${message}\n`);
  process.exit(1);
}

function heroH1Text(): string {
  try {
    return extractHeroH1Text(readFileSync(HERO_TSX, 'utf8'));
  } catch (error) {
    return fail(`${HERO_TSX}: ${(error as Error).message}`);
  }
}

const text = heroH1Text();
const faces = [...readFileSync(SUBSET_TS, 'utf8').matchAll(DATA_URI)].map((m) => m[1]);
if (faces.length !== EXPECTED_FACES) {
  fail(`want ${EXPECTED_FACES} data:font/woff2 faces in ${SUBSET_TS}, found ${faces.length}`);
}
const chars = [...new Set([...text])];
faces.forEach((payload, index) => {
  const font = fontkit.create(Buffer.from(payload, 'base64'));
  const missing = chars.filter((ch) => !font.hasGlyphForCodePoint(ch.codePointAt(0) ?? 0));
  if (missing.length > 0) {
    fail(`face ${index + 1} has no glyph for ${JSON.stringify(missing.join(''))} in the h1 "${text}"; ${REGENERATE}`);
  }
});
process.stdout.write(`hero h1 subset: ${chars.length} distinct characters covered by ${faces.length} faces\n`);
