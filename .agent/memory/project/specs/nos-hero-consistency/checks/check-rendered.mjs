#!/usr/bin/env node
// nos-hero-consistency (Brad, 25 Nov 2026): rendered checks against a NOS server you started yourself.
// This script never builds or starts a server (sweep-safety rule 1). Point it at one:
//   NOS_BASE=http://nos.localhost:<port> node check-rendered.mjs <heights|contrast|nav|motion>
// Exit 0 pass, 1 finding, 2 infrastructure (no NOS_BASE, unreachable server, unknown mode).
//
//   heights   the production layout (Brad, 30 Nov 2026: "I still prefer the before page"), at 16 widths from 320 to 2560
//             on every inner photo route: the hero is content-tall (from 1024 its min-height is the PG-1 floor
//             clamp(320px, 22vw, 380px)), and the crumbs, h1, lede, meta row and actions, looked up in the whole page,
//             all sit inside the hero element and its bounding box (Brad, 30 Nov: "the subtext pushed out"). The meta
//             row must render on every route that has one in production. The group sub-nav's top is 0 to 24px below
//             the hero's bottom, and nothing in the hero reaches past the viewport (a page-wide sideways scroll from
//             outside the hero is printed as a NOTE). The photo is zoomed out: from 1024 its
//             frame is flush right at full hero height and min(2 x height, 62% of the width, 1150px) wide; below 1024
//             it is a full-width 2:1 band. A 2:1 file then shows its full height everywhere and at least 72% of its
//             width, so the whole flower stays in it.
//   contrast  at 1024, 1280, 1440 and 2056 every hero text run clears WCAG AA (4.5:1, 3:1 for the large h1) against the
//             brightest pixel behind it, measured with the text hidden.
//   motion    at 1440 and 390 the NOS hub hero runs the SAOC home drift (none under reduced motion); no NOS
//             inner hero and no SAOC PageHero (SAOC_BASE, default NOS_BASE without "nos.") animates anything.
//   nav       a one-link nav group renders as a plain link to that page, in the top row and the menu panel.
import { chromium } from 'playwright';

const ROUTES = [
  '/about', '/what-to-expect', '/plan-your-visit', '/faq', '/programme', '/workshops',
  '/symposium', '/wosa-conference', '/conferences', '/plant-entry', '/vendors',
  '/vendors/apply', '/sponsors', '/contact', '/photo-credits', '/tickets/early-bird', '/tickets/vip',
];
// Outside the photo-hero rule (lead rulings, 25 Nov 2026), so never listed in ROUTES:
//   /                 the hub keeps its own full-bleed hero.
//   /tickets          the tickets landing page keeps its approved fan masthead (TicketsMasthead), like the hub.
//   typographic       a hero with no photograph (404, /tickets/recover, /archive) has no photo frame.
//   /media-kit        follows the rule through NosHero, but is admin-gated, so this check cannot reach it.
const EXEMPT = ['/', '/tickets', '/tickets/recover', '/archive', '/media-kit'];
// The 15 review widths of the 30 Nov sheets, plus 1288 (the old locked-box width).
const WIDTHS = [2560, 1920, 1536, 1440, 1366, 1288, 1280, 1024, 820, 768, 430, 414, 390, 375, 360, 320];
// Routes whose hero has no meta row in production (nos.saoc.co.za, measured 30 Nov 2026); every other route must render
// one inside the hero. /contact gained its two facts in PR #260 (kept).
const NO_META_ROUTES = ['/photo-credits', '/tickets/early-bird', '/tickets/vip'];
// Routes with no group sub-nav under the hero (the one-link Vendors group, R27, and pages outside the menu groups;
// measured on the rendered HTML 30 Nov 2026). Every other route must render one, starting at the hero's bottom.
const NO_SUBNAV_ROUTES = ['/vendors', '/vendors/apply', '/contact', '/photo-credits', '/tickets/early-bird', '/tickets/vip'];
// The sub-nav's top may sit at most this far below the hero's bottom (lead, 30 Nov 2026: "within about 24px").
const SUBNAV_GAP_PX = 24;
// From 1024 the copy sits over the photo frame's masked edge on the eased copy scrim; below 1024 the copy is on the solid
// ink under the photo band, so contrast is measured from 1024 up.
const CONTRAST_WIDTHS = [2056, 1440, 1280, 1024];
const DESKTOP_MIN = 1024;
// The PG-1 floor from 1024: clamp(320px, 22vw, 380px).
const FLOOR = { min: 320, vw: 0.22, max: 380 };
// The photo frame from 1024: 2:1, at most 62% of the hero and 1150px wide (Brad 18 Nov: never upscale). Below 1024 the
// photo is a full-width 2:1 band.
const FRAME_ASPECT = 2;
const FRAME_MAX_SHARE = 0.62;
const FRAME_MAX_PX = 1150;
// The narrowest window a capped frame leaves of a 2:1 file's width (62% of 1024 at the tallest copy is about 0.74).
const MIN_VISIBLE_WIDTH = 0.72;
const TOLERANCE_PX = 1;
const AA_TEXT = 4.5;
const AA_LARGE = 3;

const mode = process.argv[2];
const base = process.env.NOS_BASE;
if (!base) {
  console.error('INFRA: set NOS_BASE to a running NOS origin, e.g. http://nos.localhost:3041');
  process.exit(2);
}
if (!['heights', 'contrast', 'nav', 'motion'].includes(mode)) {
  console.error(`INFRA: unknown mode '${mode}' (heights | contrast | nav | motion)`);
  process.exit(2);
}
// motion also reads the SAOC origin (PageHero); by default NOS_BASE with the nos. subdomain dropped.
const saocBase = process.env.SAOC_BASE ?? base.replace('//nos.', '//');

const failures = [];
const fail = (msg) => failures.push(msg);
const notes = [];
for (const route of ROUTES.filter((r) => EXEMPT.includes(r))) fail(`${route} is both exempt and listed for the photo-hero rule`);

async function open(browser, width, route) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  let res;
  try {
    res = await page.goto(`${base}${route}`, { waitUntil: 'networkidle' });
  } catch (error) {
    console.error(`INFRA: ${route} @${width}: ${error.constructor.name} ${error.message}`);
    process.exit(2);
  }
  await page.evaluate(() => document.fonts.ready);
  return { page, status: res?.status() ?? 0 };
}

function measureHero() {
  const hero = document.querySelector('[data-nos-hero="inner"]');
  if (!hero) return null;
  const r = hero.getBoundingClientRect();
  const inBox = (b) => b.top >= r.top - 0.5 && b.bottom <= r.bottom + 0.5 && b.left >= r.left - 0.5 && b.right <= r.right + 0.5;
  // The hero copy is looked up in the whole document, not only inside the hero element, so a block rendered after the
  // hero (PR #260 before the 30 Nov rework moved the meta row out) is still found and fails. Rendered copy only: a
  // hidden block (the /vendors and /sponsors hero actions are display: none from 1024) has no box.
  const copy = [...document.querySelectorAll('main .nk-crumbs, main h1, [data-nos-hero-lede], [data-hero-facts], .nos-hero-actions')]
    .filter((e) => e.getClientRects().length > 0);
  const outside = copy
    .filter((e) => !hero.contains(e) || !inBox(e.getBoundingClientRect()))
    .map((e) => e.className || e.tagName.toLowerCase());
  // The meta row (dates, time, venue, host): every rendered one, with its box, for the explicit assertion.
  const meta = [...document.querySelectorAll('[data-hero-facts]')]
    .filter((e) => e.getClientRects().length > 0)
    .map((e) => {
      const b = e.getBoundingClientRect();
      return { inDom: hero.contains(e), inBox: inBox(b), top: b.top - r.top, bottom: b.bottom - r.bottom };
    });
  const subnavEl = document.querySelector('.nos-subnav');
  const subnav = subnavEl && subnavEl.getClientRects().length > 0 ? subnavEl.getBoundingClientRect() : null;
  const media = hero.querySelector('[data-nos-hero-media]')?.getBoundingClientRect() ?? null;
  const img = hero.querySelector('[data-nos-hero-media] img');
  let visible = null;
  if (img?.naturalWidth) {
    const b = img.getBoundingClientRect();
    const scale = Math.max(b.width / img.naturalWidth, b.height / img.naturalHeight);
    visible = {
      w: Math.min(1, b.width / (img.naturalWidth * scale)),
      h: Math.min(1, b.height / (img.naturalHeight * scale)),
      aspect: img.naturalWidth / img.naturalHeight,
    };
  }
  return {
    variant: hero.getAttribute('data-nos-hero-variant'),
    h: r.height,
    minH: parseFloat(getComputedStyle(hero).minHeight) || 0,
    outside,
    meta,
    subnavGap: subnav ? subnav.top - r.bottom : null,
    media: media ? { right: media.right, top: media.top - r.top, w: media.width, h: media.height } : null,
    visible,
    hscroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    // The hero's own sideways overflow: its widest rendered descendant past the viewport's right edge.
    heroOverflow: Math.max(0, ...[...hero.querySelectorAll('*')].filter((e) => e.getClientRects().length > 0 && !e.closest('[data-nos-hero-media]'))
      .map((e) => e.getBoundingClientRect().right - document.documentElement.clientWidth)),
  };
}

async function heights(browser) {
  for (const width of WIDTHS) {
    for (const route of ROUTES) {
      const { page, status } = await open(browser, width, route);
      const m = await page.evaluate(measureHero);
      await page.close();
      const tag = `${route} @${width}`;
      if (status !== 200) { fail(`${tag}: HTTP ${status}`); continue; }
      if (!m) { fail(`${tag}: no inner hero`); continue; }
      if (m.variant !== 'photo') { fail(`${tag}: hero variant ${m.variant}, want photo`); continue; }
      if (m.outside.length) fail(`${tag}: copy outside the hero: ${m.outside.join(', ')}`);
      // The meta row (Brad, 30 Nov 2026: "they all have the same issue with the subtext pushed out"): present where the
      // route has one, inside the hero element and inside its bounding box.
      const wantMeta = !NO_META_ROUTES.includes(route);
      if (wantMeta && m.meta.length === 0) fail(`${tag}: no meta row (dates/time/venue/host) rendered`);
      if (!wantMeta && m.meta.length > 0) fail(`${tag}: a meta row renders, but this route has none in production`);
      for (const x of m.meta) {
        if (!x.inDom || !x.inBox) {
          fail(`${tag}: meta row outside the hero (${x.inDom ? 'in its element' : 'not in its element'}; top ${x.top.toFixed(1)}px from the hero top, bottom ${x.bottom.toFixed(1)}px past the hero bottom)`);
        }
      }
      // The group sub-nav starts at the hero's bottom edge (within SUBNAV_GAP_PX; it measures 0 in the production layout).
      if (m.subnavGap !== null && (m.subnavGap < -TOLERANCE_PX || m.subnavGap > SUBNAV_GAP_PX)) {
        fail(`${tag}: sub-nav starts ${m.subnavGap.toFixed(1)}px from the hero's bottom, want 0 to ${SUBNAV_GAP_PX}px`);
      }
      if (m.subnavGap === null && !NO_SUBNAV_ROUTES.includes(route)) fail(`${tag}: no group sub-nav rendered`);
      if (m.heroOverflow > 0.5) fail(`${tag}: hero content reaches ${m.heroOverflow.toFixed(1)}px past the viewport`);
      if (m.hscroll > 0) notes.push(`${tag}: the page scrolls ${m.hscroll}px sideways (not from the hero)`);
      if (!m.media || !m.visible) { fail(`${tag}: no photo`); continue; }
      if (width >= DESKTOP_MIN) {
        const floor = Math.min(FLOOR.max, Math.max(FLOOR.min, FLOOR.vw * width));
        if (Math.abs(m.minH - floor) > TOLERANCE_PX) {
          fail(`${tag}: hero min-height ${m.minH}px, want clamp(320px, 22vw, 380px) = ${floor.toFixed(1)}px`);
        }
        const frameW = Math.min(FRAME_ASPECT * m.h, FRAME_MAX_SHARE * width, FRAME_MAX_PX);
        if (Math.abs(m.media.w - frameW) > TOLERANCE_PX) {
          fail(`${tag}: photo frame ${m.media.w.toFixed(1)}px wide, want min(2 x ${m.h.toFixed(1)}, 62%, 1150px) = ${frameW.toFixed(1)}px`);
        }
        if (Math.abs(m.media.right - width) > TOLERANCE_PX || Math.abs(m.media.h - m.h) > TOLERANCE_PX || Math.abs(m.media.top) > TOLERANCE_PX) {
          fail(`${tag}: the photo frame is not flush right at full hero height`);
        }
      } else if (Math.abs(m.media.w - width) > TOLERANCE_PX || Math.abs(m.media.h - width / FRAME_ASPECT) > TOLERANCE_PX) {
        fail(`${tag}: photo band ${m.media.w.toFixed(1)}x${m.media.h.toFixed(1)}, want the full-width 2:1 band`);
      }
      // Zoomed out: a 2:1 file shows its full height and at least MIN_VISIBLE_WIDTH of its width; a portrait file its width.
      if (m.visible.aspect >= FRAME_ASPECT - 0.01) {
        if (m.visible.h < 0.999 || m.visible.w < MIN_VISIBLE_WIDTH) {
          fail(`${tag}: photo shows ${(m.visible.w * 100).toFixed(0)}% x ${(m.visible.h * 100).toFixed(0)}% of the file, want its full height and >= ${MIN_VISIBLE_WIDTH * 100}% of its width`);
        }
      } else if (m.visible.w < 0.999) {
        fail(`${tag}: a portrait file must show its full width (shows ${(m.visible.w * 100).toFixed(0)}%)`);
      }
    }
  }
}

const luminance = (rgb) => {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

async function contrast(browser) {
  for (const width of CONTRAST_WIDTHS) {
    for (const route of ROUTES) {
      const { page, status } = await open(browser, width, route);
      if (status !== 200) { fail(`${route} @${width}: HTTP ${status}`); await page.close(); continue; }
      const runs = await page.evaluate(() => {
        const hero = document.querySelector('[data-nos-hero="inner"]');
        const sel = '.nk-crumbs a, .nk-crumbs [aria-current], h1, .nos-hero-lede, .hero-facts dt, .hero-facts dd';
        return [...hero.querySelectorAll(sel)].filter((e) => e.getClientRects().length).map((e) => {
          const r = e.getBoundingClientRect();
          const cs = getComputedStyle(e);
          return {
            tag: e.tagName.toLowerCase(), color: cs.color, size: parseFloat(cs.fontSize), weight: Number(cs.fontWeight),
            x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height,
          };
        });
      });
      // Hide the text (and the link underlines) so the screenshot is the ground behind it.
      await page.addStyleTag({ content: '[data-nos-hero] * { color: transparent !important; text-decoration-color: transparent !important; }' });
      for (const run of runs) {
        const png = await page.screenshot({ clip: { x: run.x, y: run.y, width: Math.max(1, run.w), height: Math.max(1, run.h) }, fullPage: true });
        const brightest = await page.evaluate(async (b64) => {
          const img = new Image();
          img.src = `data:image/png;base64,${b64}`;
          await img.decode();
          const c = document.createElement('canvas');
          c.width = img.width;
          c.height = img.height;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const d = ctx.getImageData(0, 0, c.width, c.height).data;
          let best = [0, 0, 0];
          let bestSum = -1;
          for (let i = 0; i < d.length; i += 4) {
            const s = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
            if (s > bestSum) { bestSum = s; best = [d[i], d[i + 1], d[i + 2]]; }
          }
          return best;
        }, png.toString('base64'));
        const fg = run.color.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
        const cr = ratio(luminance(fg), luminance(brightest));
        const large = run.size >= 24 || (run.size >= 18.66 && run.weight >= 700);
        const floor = large ? AA_LARGE : AA_TEXT;
        console.log(`${route} @${width} ${run.tag} ${cr.toFixed(2)}:1 (floor ${floor})`);
        if (cr < floor) fail(`${route} @${width}: ${run.tag} ${cr.toFixed(2)}:1 over rgb(${brightest}), want ${floor}:1`);
      }
      await page.close();
    }
  }
}

async function nav(browser) {
  // Desktop top row (from 1384 the full nav shows) and the menu panel below it.
  const { page } = await open(browser, 1440, '/');
  const top = await page.evaluate(() => {
    const groups = [...document.querySelectorAll('#nh .nh-item')].map((li) => ({
      trigger: li.querySelector('[data-group-trigger]')?.textContent?.trim(),
      links: li.querySelectorAll('.nh-panel a').length,
    }));
    const vendors = [...document.querySelectorAll('#nh .nh-nav a')].find((a) => a.textContent.trim() === 'Vendors');
    return { groups, vendorsHref: vendors?.getAttribute('href') ?? null };
  });
  await page.close();
  for (const g of top.groups) if (g.links < 2) fail(`top row: "${g.trigger}" is a disclosure with ${g.links} link(s)`);
  if (top.vendorsHref !== '/vendors') fail(`top row: Vendors is not a plain link to /vendors (href ${top.vendorsHref})`);

  const phone = await open(browser, 390, '/vendors/apply');
  await phone.page.click('#nh-burger');
  const drawer = await phone.page.evaluate(() => {
    const items = [...document.querySelectorAll('#nd .nd-list > li')].map((li) => {
      const button = li.querySelector('button.nd-item');
      return { button: button?.textContent?.trim() ?? null, links: li.querySelectorAll('.nd-sub a').length };
    });
    const vendors = [...document.querySelectorAll('#nd a.nd-item')].find((a) => a.textContent.trim() === 'Vendors');
    return { items, href: vendors?.getAttribute('href') ?? null, current: vendors?.getAttribute('aria-current') ?? null };
  });
  await phone.page.close();
  for (const i of drawer.items) if (i.button && i.links < 2) fail(`menu panel: "${i.button}" is a disclosure with ${i.links} link(s)`);
  if (drawer.href !== '/vendors') fail(`menu panel: Vendors is not a plain link to /vendors (href ${drawer.href})`);
  if (drawer.current !== 'page') fail(`menu panel: Vendors on /vendors/apply has aria-current ${drawer.current}, want page`);

  // R27: the Vendors pages carry no group sub-nav (one-link group), the Programme pages still do.
  for (const [route, want] of [['/vendors/apply', 0], ['/symposium', 1]]) {
    const { page: p } = await open(browser, 1440, route);
    const count = await p.evaluate(() => document.querySelectorAll('.nos-subnav').length);
    await p.close();
    if (count !== want) fail(`${route}: ${count} group sub-nav(s), want ${want}`);
  }
}

// Brad, 27 Nov 2026: "Slow pan on the home pages only". The NOS hub hero runs the SAOC home drift
// (home-hero-drift) and drops it under reduced motion; no NOS inner hero and no SAOC inner hero (PageHero)
// animates anything.
const MOTION_WIDTHS = [1440, 390];
const SAOC_PAGE_HERO_ROUTES = ['/about', '/societies', '/judging', '/events', '/sponsors', '/contact'];
const HUB_DRIFT = 'home-hero-drift';

async function animationsIn(browser, origin, route, width, selector, reducedMotion) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion });
  let res;
  try {
    res = await page.goto(`${origin}${route}`, { waitUntil: 'networkidle' });
  } catch (error) {
    console.error(`INFRA: ${origin}${route} @${width}: ${error.constructor.name} ${error.message}`);
    process.exit(2);
  }
  const names = await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return null;
    return [root, ...root.querySelectorAll('*')]
      .map((e) => getComputedStyle(e).animationName)
      .filter((n) => n && n !== 'none');
  }, selector);
  await page.close();
  return { status: res?.status() ?? 0, names };
}

async function motion(browser) {
  for (const width of MOTION_WIDTHS) {
    const hub = await animationsIn(browser, base, '/', width, '[data-nos-hero="hub"]', 'no-preference');
    if (hub.status !== 200 || hub.names === null) fail(`NOS hub @${width}: HTTP ${hub.status}, hero ${hub.names ? 'found' : 'missing'}`);
    else if (!hub.names.includes(HUB_DRIFT)) fail(`NOS hub @${width}: no ${HUB_DRIFT} (animations: ${hub.names.join(', ') || 'none'})`);
    const still = await animationsIn(browser, base, '/', width, '[data-nos-hero="hub"]', 'reduce');
    if (still.names?.length) fail(`NOS hub @${width} with reduced motion: still animates ${still.names.join(', ')}`);
    for (const route of ROUTES) {
      const m = await animationsIn(browser, base, route, width, '[data-nos-hero="inner"]', 'no-preference');
      if (m.status !== 200 || m.names === null) fail(`NOS ${route} @${width}: HTTP ${m.status}, inner hero ${m.names ? 'found' : 'missing'}`);
      else if (m.names.length) fail(`NOS ${route} @${width}: inner hero animates ${m.names.join(', ')}`);
    }
    for (const route of SAOC_PAGE_HERO_ROUTES) {
      const m = await animationsIn(browser, saocBase, route, width, '[data-page-hero]', 'no-preference');
      if (m.status !== 200 || m.names === null) fail(`SAOC ${route} @${width}: HTTP ${m.status}, PageHero ${m.names ? 'found' : 'missing'}`);
      else if (m.names.length) fail(`SAOC ${route} @${width}: PageHero animates ${m.names.join(', ')}`);
    }
  }
}

const browser = await chromium.launch();
try {
  await { heights, contrast, nav, motion }[mode](browser);
} finally {
  await browser.close();
}
for (const n of notes) console.log(`NOTE ${n}`);
if (failures.length) {
  console.log(`FAIL (${mode})`);
  for (const f of failures) console.log(`- ${f}`);
  process.exit(1);
}
console.log(`nos-hero-consistency ${mode} pass`);
