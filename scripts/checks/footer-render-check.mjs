// Mission nos-site-split — footer render gate (NOS Design footer-serif-ruling FT1-FT8).
// Starts `next start` (needs a prior `pnpm build`) on a fixed local port with sandbox-only env, then drives
// Chromium against the SAOC and NOS footers. Read-only: GET only; the admin pill's whoami call is stubbed
// in the browser, nothing is sent to the server.
//   FT1  at 1280 and 1440 the three gaps between the four columns are equal within 1px
//   FT2/3 each column's heading and first link share its left x; headings share a top line; the first
//        item sits 16px under the heading; list rows are a 44px pitch
//   FT4  WOSA appears once per footer (one link, one mention)
//   bar  the legal links in the bottom bar are spaced by one gap, equal within 1px; the Media kit link
//        is absent for an anonymous visitor and present when whoami (stubbed) confirms a session;
//        whoami is requested exactly once per page load in both runs
//   ink  the brand artwork's visible ink (alpha > 0, not its box) starts on the headings' top line, and on
//        NOS the ink's right edge to the Explore column equals the other column gaps
//   icon both footers' external links carry the same lucide arrow (same size and stroke), no text glyph
//   FT6  the SAOC tagline is 11px
//   FT7  the admin pill's box never intersects the bottom bar, at the page end and part-way
// Screenshots go to ../split-shots (relative to the worktree), footer-NAME.png. Exit 1 on any failed assertion.
import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { chromium } from '@playwright/test';

const PORT = 3218;
const SAOC_HOST = `saoc.localhost:${PORT}`;
const NOS_HOST = `nos.localhost:${PORT}`;
const CREDENTIALS = { username: 's', password: 'p' };
const SHOT_DIR = '../split-shots';
const LOG_DIR = '.tmp/sandbox/nos-split';
const WIDE_VIEWPORTS = [1280, 1440];
const SHOT_VIEWPORTS = [[390, 844], [1280, 800], [1440, 900]];
const GAP_TOLERANCE = 1;
const ROW_PITCH = 44;
const HEADING_TO_FIRST_ITEM = 16;
const ITEM_TOLERANCE = 2;
const TAGLINE_PX = 11;
const SITES = [
  ['saoc', SAOC_HOST, 'footer', '[data-footer-bar]'],
  ['nos', NOS_HOST, '#nf', '[data-footer-bar]'],
];

mkdirSync(SHOT_DIR, { recursive: true });
mkdirSync(LOG_DIR, { recursive: true });
const log = openSync(`${LOG_DIR}/footer-check-start.log`, 'w');
const server = spawn('node_modules/.bin/next', ['start', '-p', String(PORT)], {
  stdio: ['ignore', log, log],
  env: {
    ...process.env,
    NODE_ENV: 'production',
    BETA_BASIC_AUTH_USER: CREDENTIALS.username,
    BETA_BASIC_AUTH_PASSWORD: CREDENTIALS.password,
    SITE_PUBLIC_LAUNCH: '',
    NEXT_PUBLIC_SAOC_SITE_URL: `http://${SAOC_HOST}`,
    NEXT_PUBLIC_NOS_SITE_URL: `http://${NOS_HOST}`,
    SITE_URL: `http://${SAOC_HOST}`,
  },
});

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures += 1;
}

async function waitUp() {
  for (let i = 0; i < 90; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/`, { headers: { Host: SAOC_HOST, Authorization: `Basic ${Buffer.from('s:p').toString('base64')}` } });
      if (res.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`next start did not come up; see ${LOG_DIR}/footer-check-start.log`);
}

async function open(browser, host, [width, height], { admin = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, httpCredentials: { ...CREDENTIALS, send: 'always' } });
  const page = await context.newPage();
  const whoami = { count: 0 };
  page.on('request', (request) => {
    if (request.url().includes('/api/admin/whoami')) whoami.count += 1;
  });
  if (admin) await page.route('**/api/admin/whoami', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"admin":true}' }));
  await page.goto(`http://${host}/`, { waitUntil: 'networkidle' });
  return { context, page, whoami };
}

/** Geometry of every footer column: box, heading, first link or field, first item top. */
function measureColumns(root) {
  const footer = document.querySelector(root);
  const grid = footer.firstElementChild;
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  };
  return [...grid.children].map((col) => {
    const heading = col.querySelector('.nf-head, div.font-mono');
    const first = col.querySelector('a, input');
    const rows = [...col.querySelectorAll('ul > li')].map((li) => li.getBoundingClientRect().top);
    return {
      box: rect(col),
      heading: heading ? rect(heading) : null,
      first: first ? rect(first) : null,
      block: col.querySelector('p') ? rect(col.querySelector('p')) : null,
      rows,
    };
  });
}

async function checkColumns(browser) {
  for (const width of WIDE_VIEWPORTS) {
    for (const [site, host, root] of SITES) {
      const { context, page } = await open(browser, host, [width, 900]);
      const cols = await page.evaluate(measureColumns, root);
      const tag = `${site} ${width}`;
      check(`FT1 ${tag}: four columns`, cols.length === 4, `found ${cols.length}`);
      const gaps = [1, 2, 3].map((i) => cols[i].box.left - cols[i - 1].box.right);
      check(`FT1 ${tag}: gaps equal within ${GAP_TOLERANCE}px`, Math.max(...gaps) - Math.min(...gaps) <= GAP_TOLERANCE, gaps.map((g) => g.toFixed(1)).join(' / '));
      cols.slice(1).forEach((col, i) => {
        if (col.heading) check(`FT2 ${tag}: column ${i + 2} heading left == column left`, Math.abs(col.heading.left - col.box.left) <= GAP_TOLERANCE, `${col.heading.left.toFixed(1)} vs ${col.box.left.toFixed(1)}`);
        if (col.first) check(`FT2 ${tag}: column ${i + 2} first link left == column left`, Math.abs(col.first.left - col.box.left) <= GAP_TOLERANCE, `${col.first.left.toFixed(1)} vs ${col.box.left.toFixed(1)}`);
        if (col.heading && col.rows[0] !== undefined) {
          const drop = col.rows[0] - col.heading.bottom;
          check(`FT3 ${tag}: column ${i + 2} first row ${HEADING_TO_FIRST_ITEM}px under heading`, Math.abs(drop - HEADING_TO_FIRST_ITEM) <= ITEM_TOLERANCE, `${drop.toFixed(1)}px`);
        }
        const pitches = col.rows.slice(1).map((top, k) => top - col.rows[k]);
        if (pitches.length) check(`FT3 ${tag}: column ${i + 2} row pitch ${ROW_PITCH}px`, pitches.every((p) => Math.abs(p - ROW_PITCH) <= GAP_TOLERANCE), pitches.map((p) => p.toFixed(1)).join(','));
      });
      const touch = cols[3];
      if (touch.heading && touch.block) {
        const drop = touch.block.top - touch.heading.bottom;
        check(`FT3 ${tag}: blurb ${HEADING_TO_FIRST_ITEM}px under its heading`, Math.abs(drop - HEADING_TO_FIRST_ITEM) <= ITEM_TOLERANCE, `${drop.toFixed(1)}px`);
      }
      const headingTops = cols.slice(1).filter((c) => c.heading).map((c) => c.heading.top);
      if (headingTops.length > 1) check(`FT3 ${tag}: headings share a top line`, Math.max(...headingTops) - Math.min(...headingTops) <= GAP_TOLERANCE, headingTops.map((t) => t.toFixed(1)).join(','));
      await context.close();
    }
  }
}

async function checkBarLinkGaps(browser) {
  for (const width of WIDE_VIEWPORTS) {
    for (const [site, host, , barSelector] of SITES) {
      for (const admin of [false, true]) {
        const { context, page, whoami } = await open(browser, host, [width, 900], { admin });
        const kit = page.locator(`${barSelector} a[href$="/media-kit"]`);
        if (admin) await kit.waitFor({ state: 'attached', timeout: 5000 }).catch(() => undefined);
        const who = admin ? 'signed in' : 'anonymous';
        check(`media kit ${site} ${width}: ${who} ${admin ? 'sees' : 'does not see'} the link`, (await kit.count()) === (admin ? 1 : 0), `count=${await kit.count()}`);
        const boxes = await page.$$eval(`${barSelector} a`, (links) =>
          links.map((a) => {
            const r = a.getBoundingClientRect();
            return { left: r.left, right: r.right };
          }),
        );
        const gaps = boxes.slice(1).map((b, i) => b.left - boxes[i].right);
        check(`bar ${site} ${width} ${who}: ${boxes.length} legal links, gaps equal within ${GAP_TOLERANCE}px`, boxes.length > 1 && Math.max(...gaps) - Math.min(...gaps) <= GAP_TOLERANCE, gaps.map((g) => g.toFixed(1)).join(' / '));
        check(`whoami ${site} ${width} ${who}: exactly one request per page load`, whoami.count === 1, `requests=${whoami.count}`);
        await context.close();
      }
    }
  }
}

const INK_ALPHA = 16;
const INK_TOP_TOLERANCE = 2;
const ICON_SIZE = '14';
const ICON_STROKE = '1.5';

// Runs in the page: the brand artwork's visible ink rectangle (CSS px) and the column geometry beside it.
async function measureInk([root, imgSelector, headingSelector, alphaMin]) {
  const footer = document.querySelector(root);
  footer.scrollIntoView();
  const img = [...footer.querySelectorAll(imgSelector)].find((i) => i.getBoundingClientRect().width > 0);
  for (let i = 0; i < 50 && !(img.complete && img.currentSrc); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  const bitmap = await createImageBitmap(await (await fetch(img.currentSrc)).blob());
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let top = canvas.height;
  let right = 0;
  for (let y = 0; y < canvas.height; y += 1) {
    for (let x = 0; x < canvas.width; x += 1) {
      if (data[(y * canvas.width + x) * 4 + 3] > alphaMin) {
        if (y < top) top = y;
        if (x > right) right = x;
      }
    }
  }
  const box = img.getBoundingClientRect();
  const scale = box.width / canvas.width;
  const cols = [...footer.firstElementChild.children].map((c) => c.getBoundingClientRect());
  const heading = footer.firstElementChild.children[1].querySelector(headingSelector).getBoundingClientRect();
  return { inkTop: box.top + top * scale, inkRight: box.left + (right + 1) * scale, headingTop: heading.top, cols: cols.map((c) => ({ left: c.left, right: c.right })) };
}

async function checkInkAndIcon(browser) {
  const targets = [
    ['saoc', SAOC_HOST, 'footer', 'img[src*="saoc-emblem"]', 'div.font-mono'],
    ['nos', NOS_HOST, '#nf', '.nf-lockup img', '.nf-head'],
  ];
  for (const width of WIDE_VIEWPORTS) {
    for (const [site, host, root, imgSelector, headingSelector] of targets) {
      const { context, page } = await open(browser, host, [width, 900]);
      const ink = await page.evaluate(measureInk, [root, imgSelector, headingSelector, INK_ALPHA]);
      check(`ink ${site} ${width}: artwork top on the headings' top line`, Math.abs(ink.inkTop - ink.headingTop) <= INK_TOP_TOLERANCE, `ink top ${ink.inkTop.toFixed(1)} vs heading top ${ink.headingTop.toFixed(1)}`);
      if (site === 'nos') {
        const gaps = [ink.cols[1].left - ink.inkRight, ink.cols[2].left - ink.cols[1].right, ink.cols[3].left - ink.cols[2].right];
        check(`ink nos ${width}: brand-to-Explore gap (from the ink) equals the other gaps`, Math.max(...gaps) - Math.min(...gaps) <= GAP_TOLERANCE, gaps.map((g) => g.toFixed(1)).join(' / '));
      }
      const icons = await page.evaluate((selector) => {
        const footer = document.querySelector(selector);
        return {
          svgs: [...footer.querySelectorAll('svg.lucide-arrow-up-right')].map((el) => `${el.getAttribute('width')}/${el.getAttribute('stroke-width')}`),
          glyphs: (footer.textContent.match(/↗/g) ?? []).length,
        };
      }, root);
      check(`icon ${site} ${width}: lucide arrow ${ICON_SIZE}/${ICON_STROKE}, no text glyph`, icons.svgs.length > 0 && icons.svgs.every((v) => v === `${ICON_SIZE}/${ICON_STROKE}`) && icons.glyphs === 0, `${icons.svgs.join(',')} glyphs=${icons.glyphs}`);
      await context.close();
    }
  }
}

async function checkWosaAndTagline(browser) {
  for (const [site, host, root] of SITES) {
    const { context, page } = await open(browser, host, [1440, 900]);
    const wosa = await page.evaluate((selector) => {
      const footer = document.querySelector(selector);
      return {
        links: footer.querySelectorAll('a[href*="wildorchids.co.za"]').length,
        mentions: (footer.textContent.match(/Wild Orchids/g) ?? []).length,
        heading: /Looking for wild orchids/i.test(footer.textContent),
      };
    }, root);
    check(`FT4 ${site}: one WOSA link`, wosa.links === 1, `links=${wosa.links}`);
    check(`FT4 ${site}: one WOSA mention, no second block`, wosa.mentions === 1 && !wosa.heading, `mentions=${wosa.mentions}`);
    if (site === 'saoc') {
      const size = await page.evaluate((selector) => {
        const tag = [...document.querySelector(selector).querySelectorAll('span')].find((el) => /MAKING A DIFFERENCE/i.test(el.textContent) && el.children.length === 0);
        return tag ? parseFloat(getComputedStyle(tag).fontSize) : null;
      }, root);
      check(`FT6 ${site}: tagline ${TAGLINE_PX}px`, size === TAGLINE_PX, `${size}px`);
    }
    await context.close();
  }
}

const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

async function checkAdminPill(browser) {
  for (const [site, host, , barSelector] of SITES) {
    for (const [width, height] of SHOT_VIEWPORTS) {
      const { context, page } = await open(browser, host, [width, height], { admin: true });
      const pill = page.locator('div.fixed.right-4.z-40');
      await pill.waitFor({ state: 'attached' });
      const bar = page.locator(barSelector);
      for (const [label, at] of [['page end', 1], ['half bar', 0.5]]) {
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        if (at < 1) {
          const barHeight = await bar.evaluate((el) => el.getBoundingClientRect().height);
          await page.evaluate((px) => window.scrollBy(0, -px), barHeight * (1 - at));
        }
        await page.waitForTimeout(250);
        const [visiblePill, barBox] = await Promise.all([pill.boundingBox(), bar.boundingBox()]);
        const a = { left: visiblePill.x, right: visiblePill.x + visiblePill.width, top: visiblePill.y, bottom: visiblePill.y + visiblePill.height };
        const b = { left: barBox.x, right: barBox.x + barBox.width, top: barBox.y, bottom: barBox.y + barBox.height };
        check(`FT7 ${site} ${width}: pill clear of the bottom bar (${label})`, !intersects(a, b), `pill y=${Math.round(a.top)}-${Math.round(a.bottom)} bar y=${Math.round(b.top)}-${Math.round(b.bottom)}`);
      }
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${SHOT_DIR}/footer-${site}-pill-${width}.png` });
      await context.close();
    }
  }
}

async function shoot(browser) {
  for (const [site, host, root] of SITES) {
    for (const viewport of SHOT_VIEWPORTS) {
      const { context, page } = await open(browser, host, viewport);
      const footer = page.locator(root);
      await footer.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await footer.screenshot({ path: `${SHOT_DIR}/footer-${site}-${viewport[0]}.png` });
      await context.close();
    }
  }
}

try {
  await waitUp();
  const browser = await chromium.launch();
  await checkColumns(browser);
  await checkBarLinkGaps(browser);
  await checkInkAndIcon(browser);
  await checkWosaAndTagline(browser);
  await checkAdminPill(browser);
  await shoot(browser);
  await browser.close();
} finally {
  server.kill();
}
console.log(failures === 0 ? 'footer render check: all passed' : `footer render check: ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
