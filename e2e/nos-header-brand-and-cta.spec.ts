// =============================================================
// SAOC — e2e/nos-header-brand-and-cta.spec.ts
// Mission nos-site-split F3 (NOS Design R1.1, R1.2, R1.5). Replaces mega-menu-f8-logo-and-tickets-
// rail.spec.ts, which tested the lead block and ticket rail of the SAOC site's old National Show
// mega. The show is its own site now; its header is the supplied full-colour lockup, the three
// disclosure groups, Show sponsors, Past shows, Contact and the Tickets call to action. There is
// no lead block, no ticket rail and no SAOC utility bar on the NOS host.
//
// Every assertion reads COMPUTED style or MEASURED layout on real rendered DOM — a source-text
// grep for a className string is never sufficient (this project's audited "assertion satisfiable
// without the property it claims to prove" defect class).
import { expect, test } from '@playwright/test';

import { SHOW_TITLE_EXPANDED } from '../lib/show-title';
import { NOS_TICKETS, cleanHref } from './utils/nos-nav-hrefs';
import { expectHopFollows, newTabName, nosBase } from './utils/site-urls';

const NOS_ROYAL_PURPLE = 'rgb(33, 26, 87)'; // --nc-royal #211A57
const NOS_GROUND = 'rgb(251, 250, 240)'; // --nc-ground #FBFAF0
const LOCKUP_FILE = 'nos-full-colour-horizontal';
const LOCKUP_ALT = SHOW_TITLE_EXPANDED;
const LOCKUP_BOX_WIDE = 448;
const PHONE_WIDTH = 390;
// Below 768px, the link box is min(container, 288px); a 390px phone has 358px available.
const LOCKUP_INK_PHONE = 288;
const LOCKUP_INK_ROW = 405;
const TOLERANCE_PX = 1.5;

test.describe('NOS header — lockup and Tickets call to action', () => {
  test('the full-colour lockup links to the NOS home and renders at its box width', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${nosBase(baseURL!)}/faq`);

    const brand = page.locator('header#nh .nh-brand');
    await expect(brand).toHaveAttribute('href', '/');
    const img = brand.getByRole('img', { name: LOCKUP_ALT });
    await expect(img).toBeVisible();
    const sources = `${await img.getAttribute('src')} ${(await img.getAttribute('srcset')) ?? ''}`;
    expect(decodeURIComponent(sources)).toContain(LOCKUP_FILE);

    const naturalWidth = await img.evaluate((el) => (el as HTMLImageElement).naturalWidth);
    expect(naturalWidth, 'the lockup image did not load').toBeGreaterThan(0);
    const box = await img.boundingBox();
    expect(Math.abs(box!.width - LOCKUP_BOX_WIDE)).toBeLessThanOrEqual(TOLERANCE_PX);
  });

  // Phones use overlay scrollbars: emulate one so SG-1's
  // `scrollbar-gutter: stable` reserves nothing, as on a real device.
  test.describe('on an emulated phone', () => {
    test.use({
      viewport: { width: PHONE_WIDTH, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 3,
    });

    test('the lockup is capped at 288px on a phone', async ({ page, baseURL }) => {
      await page.goto(`${nosBase(baseURL!)}/`);

      const brand = page.locator('header#nh .nh-brand');
      await expect(brand.getByRole('img', { name: LOCKUP_ALT })).toBeVisible();
      const clientWidth = await page.evaluate(() => document.documentElement.clientWidth);
      expect(clientWidth, 'the scrollbar gutter must be zero on a phone').toBe(PHONE_WIDTH);
      const box = await brand.boundingBox();
      expect(Math.abs(box!.width - LOCKUP_INK_PHONE)).toBeLessThanOrEqual(TOLERANCE_PX);
      expect(box!.width).toBeLessThan(clientWidth - 2 * 16);
    });
  });

  test('the lockup is the 405px footprint at the row breakpoint (780) and just below it (779)', async ({
    page,
    baseURL,
  }) => {
    for (const width of [780, 779]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${nosBase(baseURL!)}/`);
      const box = await page.locator('header#nh .nh-brand').boundingBox();
      expect(Math.abs(box!.width - LOCKUP_INK_ROW), `lockup width at ${width}px`).toBeLessThanOrEqual(
        TOLERANCE_PX,
      );
    }
  });

  for (const width of [1440, 1384, 1280, 390]) {
    test(`Tickets is the royal-purple call to action, last in the bar, at ${width}px`, async ({
      page,
      baseURL,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${nosBase(baseURL!)}/faq`);

      const header = page.locator('header#nh');
      const cta = header.getByRole('link', { name: NOS_TICKETS.label, exact: true });
      await expect(cta).toBeVisible();
      await expect(cta).toHaveAttribute('href', cleanHref(NOS_TICKETS));

      expect(await cta.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(NOS_ROYAL_PURPLE);
      expect(await cta.evaluate((el) => getComputedStyle(el).color)).toBe(NOS_GROUND);

      // Far right at every width: on desktop nothing in the bar sits to its right; on a phone only
      // the Menu button does.
      const ctaBox = (await cta.boundingBox())!;
      const others = header.locator('.nh-bar a:visible, .nh-bar button:visible');
      const count = await others.count();
      for (let i = 0; i < count; i++) {
        const other = others.nth(i);
        if ((await other.evaluate((el) => el.classList.contains('nh-cta'))) === true) continue;
        const otherBox = (await other.boundingBox())!;
        if (width >= 1384) {
          expect(otherBox.x + otherBox.width, 'something sits to the right of Tickets').toBeLessThanOrEqual(
            ctaBox.x + TOLERANCE_PX,
          );
        }
      }
    });
  }

  test('the header has no lead block and no ticket rail', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${nosBase(baseURL!)}/`);

    const header = page.locator('header#nh');
    for (const group of ['Visit', 'Programme']) {
      await header.getByRole('button', { name: group, exact: true }).click();
      await expect(header.getByRole('heading')).toHaveCount(0);
    }
    // A one-link group is a plain link to its page, not a disclosure (Brad, 25 Nov 2026).
    await expect(header.getByRole('button', { name: 'Vendors', exact: true })).toHaveCount(0);
    await expect(header.getByRole('link', { name: 'Vendors', exact: true })).toHaveAttribute('href', '/vendors');
    for (const name of ['Day Visitor', 'Weekend Pass', 'Buy tickets']) {
      await expect(header.getByRole('link', { name })).toHaveCount(0);
    }
    // Exact: the brand lockup link is named "The National Orchid Show - Western Cape 2027, National
    // Show home", which a substring match would catch. Only a standalone lead-label link is banned.
    await expect(
      header.getByRole('link', { name: 'National Orchid Show - Western Cape 2027', exact: true }),
    ).toHaveCount(0);
  });

  test('Contact stays on the NOS site as a same-tab link to the show contact page', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${nosBase(baseURL!)}/`);

    const contact = page.locator('header#nh').getByRole('link', { name: 'Contact', exact: true });
    const href = (await contact.getAttribute('href')) ?? '';
    const url = new URL(href, page.url());
    expect(url.pathname).toBe('/contact');
    expect(url.hostname.startsWith('nos.')).toBe(true);
    await expect(contact).not.toHaveAttribute('target', /.+/);
  });
});

test.describe('chrome scope — each site wears only its own chrome', () => {
  test('the NOS host has no SAOC utility bar and no SAOC header', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${nosBase(baseURL!)}/`);

    await expect(page.getByRole('region', { name: 'Utility bar' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Join a society' })).toHaveCount(0);
    await expect(page.locator('header#nh')).toHaveCount(1);
  });

  test('the SAOC host has no NOS header and no mega menu', async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');

    await expect(page.locator('header#nh')).toHaveCount(0);
    await expect(page.getByRole('menu')).toHaveCount(0);
    const showLink = page.locator('header').getByRole('link', { name: newTabName('National Orchid Show') });
    await expect(showLink).toHaveCount(1);
    // Brad 26 Nov: the link to the other site opens in a new tab.
    await expect(showLink).toHaveAttribute('target', '_blank');
    await expect(showLink).toHaveAttribute('rel', /noopener/);
    // The link is a hop (crossSiteHref), answered by a redirect to the NOS origin of this environment.
    const href = (await showLink.getAttribute('href')) ?? '';
    expect(href).toBe('/go/nos/');
    await expectHopFollows(request, page.url(), href, {
      origin: new URL(nosBase(baseURL!)).origin,
      pathname: '/',
    });
  });
});
