// =============================================================
// SAOC - scripts/hero-studio-export.mjs
// Headless export of the Hero Studio: renders each page's desktop, tablet and phone hero frames from saved
// picks, so the studio and the live site can be compared side by side (same page, same width).
//
//   node scripts/hero-studio-export.mjs --studio <path to the studio index.html> --picks <dir> --out <dir>
//        [--page about,hub,saoc-home-1]
//
//   --studio  the Hero Studio page (a local file; it is opened with file://, nothing is uploaded);
//   --picks   a folder of <page id>.json saved picks ({ desktop, tablet, phone, approvedAt });
//   --out     where the PNGs go: <page id>-<1440|820|390>-studio.png, one per frame;
//   --page    only these page ids; without it every page that has a pick file is rendered.
//
// The studio reads its picks from window.claude.use('db'). This runner stubs that with a fake document store
// that serves the pick files, then opens each page and screenshots its three frames. Serial, one browser.
// =============================================================

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { chromium } from 'playwright';

const FRAMES = [
  { selector: '.hero.bp-d', width: 1440 },
  { selector: '.hero.bp-t', width: 820 },
  { selector: '.hero.bp-p', width: 390 },
];
const VIEWPORT = { width: 1900, height: 1200 };
const LOAD_MS = 1500;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key.startsWith('--') || value === undefined) throw new Error(`bad argument near "${key}"`);
    out[key.slice(2)] = value;
  }
  for (const required of ['studio', 'picks', 'out']) {
    if (!out[required]) throw new Error(`missing --${required}`);
  }
  return out;
}

function readPicks(dir) {
  const picks = {};
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.json')) picks[name.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  }
  return picks;
}

// Stand-in for window.claude.use('db'): doc(path).onSnapshot feeds the saved pick; set() is a no-op.
function installFakeDb(picks) {
  window.claude = {
    use: async () => ({
      doc: (docPath) => ({
        set: async () => {},
        onSnapshot: (onNext) => {
          const id = docPath.replace('picks/', '');
          setTimeout(() => onNext({
            exists: Boolean(picks[id]),
            data: () => picks[id],
            metadata: { fromCache: false, hasPendingWrites: false },
          }), 0);
        },
      }),
    }),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const studioPath = path.resolve(args.studio);
  const outDir = path.resolve(args.out);
  const picks = readPicks(path.resolve(args.picks));
  const pages = args.page ? args.page.split(',') : Object.keys(picks);
  const unknown = pages.filter((id) => !picks[id]);
  if (unknown.length) throw new Error(`no pick file for: ${unknown.join(', ')}`);
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await chromium.launch();
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(installFakeDb, picks);
    await page.goto(pathToFileURL(studioPath).href);
    for (const id of pages) {
      // The studio restores the last open page from localStorage on load, so a reload opens each page.
      await page.evaluate((pid) => localStorage.setItem('heroStudio.page', pid), id);
      await page.reload();
      await page.waitForTimeout(LOAD_MS);
      for (const frame of FRAMES) {
        const hero = page.locator(frame.selector).first();
        await hero.scrollIntoViewIfNeeded();
        await hero.screenshot({ path: path.join(outDir, `${id}-${frame.width}-studio.png`) });
      }
      process.stdout.write(`${id}: 3 frames\n`);
    }
  } finally {
    await browser.close();
  }
  if (errors.length) throw new Error(`studio page errors:\n${errors.join('\n')}`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
