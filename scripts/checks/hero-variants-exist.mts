// Every width the hero srcset advertises must have a generated file.
//   pnpm exec tsx scripts/checks/hero-variants-exist.mts
// Reads the referenced hero sources of lib/hero-source-widths.json, asks lib/image-loader.ts for each
// hero's AVIF and WebP srcset, and checks every URL exists under public/. Run after scripts/generate-image-variants.mjs (the build does).
// Exit 0 clean, 1 missing files.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { referencedHeroSources } from '../lib/referenced-hero-sources.mjs';
import { heroVariantSrcSet, type HeroImageFormat } from '../../lib/image-loader';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FORMATS: HeroImageFormat[] = ['avif', 'webp'];
const SRCSET_ENTRY = /^(\S+) \d+w$/;

const nativeWidths = JSON.parse(readFileSync(resolve(ROOT, 'lib/hero-source-widths.json'), 'utf8')) as Record<string, number>;
const { live, smallBox, standardOnly } = await referencedHeroSources(ROOT, nativeWidths);
const sources = [...live, ...standardOnly];
for (const [file, expected] of [
  ['lib/hero-standard-only-sources.json', standardOnly],
  ['lib/hero-small-box-sources.json', smallBox],
] as const) {
  const committed = JSON.parse(readFileSync(resolve(ROOT, file), 'utf8')) as string[];
  if (JSON.stringify([...expected].sort()) !== JSON.stringify([...committed].sort())) {
    process.stderr.write(`${file} is stale; it must list exactly:\n${JSON.stringify([...expected].sort(), null, 2)}\n`);
    process.exit(1);
  }
}
const missing: string[] = [];
let checked = 0;
for (const source of sources) {
  for (const format of FORMATS) {
    const srcSet = heroVariantSrcSet(source, format);
    if (srcSet === null) continue;
    for (const entry of srcSet.split(', ')) {
      const url = SRCSET_ENTRY.exec(entry)?.[1];
      if (!url) throw new Error(`unparseable srcset entry "${entry}" for ${source}`);
      checked += 1;
      if (!existsSync(resolve(ROOT, 'public', url.replace(/^\//, '')))) missing.push(url);
    }
  }
}
if (missing.length > 0) {
  process.stderr.write(`hero variants missing (${missing.length}):\n${missing.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`hero variants: ${checked} srcset files exist for ${sources.length} sources\n`);
