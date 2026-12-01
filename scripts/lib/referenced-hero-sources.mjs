// Which hero sources the site actually uses. A hero source (lib/hero-source-widths.json) gets the large
// q88 WebP and AVIF set only when its /images/... path appears in the site's own code or data. The
// manifests that list every source and the credits table are skipped: they mention photographs the
// site never shows (the Hero Studio's unused pool, the uncut originals behind a cut).
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const SCANNED_DIRS = ['app', 'components', 'lib'];
const SCANNED_EXTENSION = /\.(tsx?|mts|mjs|css|json)$/;
const SKIPPED_DIRS = new Set(['node_modules', '.next', '_opt']);
// Files that list sources without using them.
const SKIPPED_FILES = new Set([
  'lib/hero-source-widths.json',
  'lib/hero-studio-sources.json',
  'lib/hero-derived-sources.json',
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

/** The hero sources (keys of lib/hero-source-widths.json, e.g. "/images/heroes/x.jpg") the site code mentions. */
export async function referencedHeroSources(root, sourceWidths) {
  const chunks = [];
  for (const dir of SCANNED_DIRS) {
    for await (const file of walk(root, dir)) chunks.push(await readFile(path.join(root, file), 'utf8'));
  }
  const text = chunks.join('\n');
  return new Set(Object.keys(sourceWidths).filter((source) => text.includes(source)));
}
