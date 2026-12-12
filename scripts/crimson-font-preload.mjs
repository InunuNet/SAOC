// Maps the Crimson Pro font preloads (normal and italic) to the files next/font emits for them (F1e).
//
// next/font names each file with a content hash (`CrimsonPro_latin_normal-s.<hash>.woff2`), so the
// preload <link>s in components/site-chrome/SaocFontPreload.tsx need those exact names. The names are
// committed in components/site-chrome/crimson-preload.json and imported at build time, so the
// server does no filesystem work. This script keeps the mapping honest:
//   node scripts/crimson-font-preload.mjs --write    regenerate it from .next/static/media
//   node scripts/crimson-font-preload.mjs --verify   fail unless it names files the build emitted
// `pnpm build` runs --verify after `next build`, so a stale mapping fails the build instead of
// shipping a preload for a file that does not exist (which would also fetch the font twice).

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const MEDIA_DIR = join(ROOT, '.next', 'static', 'media');
const MAPPING_PATH = join(ROOT, 'components', 'site-chrome', 'crimson-preload.json');
const FACES = [
  { key: 'file', pattern: /^CrimsonPro_latin_normal-.*\.woff2$/, label: 'CrimsonPro_latin_normal' },
  { key: 'italicFile', pattern: /^CrimsonPro_latin_italic-.*\.woff2$/, label: 'CrimsonPro_latin_italic' },
];

function emittedFile(face) {
  const files = readdirSync(MEDIA_DIR).filter((name) => face.pattern.test(name));
  if (files.length !== 1) {
    throw new Error(`expected exactly one ${face.label} woff2 in ${MEDIA_DIR}, found ${files.length}`);
  }
  return files[0];
}

const mode = process.argv[2];
if (mode === '--write') {
  const mapping = Object.fromEntries(FACES.map((face) => [face.key, emittedFile(face)]));
  writeFileSync(MAPPING_PATH, `${JSON.stringify(mapping, null, 2)}\n`);
  console.log(`crimson-preload: wrote ${MAPPING_PATH}`);
} else if (mode === '--verify') {
  const mapping = JSON.parse(readFileSync(MAPPING_PATH, 'utf8'));
  let stale = false;
  for (const face of FACES) {
    const emitted = emittedFile(face);
    if (mapping[face.key] !== emitted) {
      stale = true;
      console.error(
        `crimson-preload: ${MAPPING_PATH} names ${mapping[face.key]} for ${face.key} but the build emitted ${emitted}.`,
      );
    } else {
      console.log(`crimson-preload: ok (${emitted})`);
    }
  }
  if (stale) {
    console.error('Run: node scripts/crimson-font-preload.mjs --write, then commit it.');
    process.exit(1);
  }
} else {
  console.error('usage: crimson-font-preload.mjs --write | --verify');
  process.exit(2);
}
