// =============================================================
// SAOC — e2e/nos-hub-tablet-order.spec.ts
// The NOS hub hero below 1024px follows the Hero Studio pick (mission studio-heroes): the photograph is
// full-bleed behind the copy at 390 to 1023, the h1 sits inside the hero on the photograph, and the facts
// row and the CTAs stay inside the hero, after the h1, reachable, with no horizontal scroll.
// Measures bounding boxes on the rendered DOM, never a class name.
// =============================================================
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { nosBase } from './utils/site-urls';

const WIDTHS = [390, 768, 1023];
const VIEWPORT_HEIGHT = 900;
const SLOP_PX = 1;
// The studio pick's frame height is the hero's minimum: tablet 520px, phone 600px.
const TABLET_MIN_WIDTH = 768;
const TABLET_MIN_HEIGHT = 520;
const PHONE_MIN_HEIGHT = 600;

async function openHub(page: Page, baseURL: string, width: number) {
  await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
  await page.goto(`${nosBase(baseURL)}/`);
  const hero = page.locator('[data-nos-hero="hub"]');
  await expect(hero.locator('[data-hero-studio-media]')).toBeVisible();
  return hero;
}

test.describe('NOS hub — full-bleed studio hero below 1024px', () => {
  for (const width of WIDTHS) {
    test(`at ${width}px the photo fills the hero and the copy sits on it`, async ({
      page,
      baseURL,
    }) => {
      const hero = await openHub(page, baseURL!, width);
      const [heroBox, mediaBox, h1Box] = await Promise.all([
        hero.boundingBox(),
        hero.locator('[data-hero-studio-media]').boundingBox(),
        hero.locator('h1').boundingBox(),
      ]);
      if (!heroBox || !mediaBox || !h1Box) throw new Error('hub hero, photo or h1 has no box');

      // Full-bleed: the photograph covers the whole hero, edge to edge.
      expect(Math.abs(mediaBox.x - heroBox.x)).toBeLessThanOrEqual(SLOP_PX);
      expect(Math.abs(mediaBox.y - heroBox.y)).toBeLessThanOrEqual(SLOP_PX);
      expect(Math.abs(mediaBox.width - width)).toBeLessThanOrEqual(SLOP_PX);
      expect(Math.abs(mediaBox.height - heroBox.height)).toBeLessThanOrEqual(SLOP_PX);

      // The h1 is inside the hero, over the photograph.
      expect(h1Box.y).toBeGreaterThanOrEqual(mediaBox.y - SLOP_PX);
      expect(h1Box.y + h1Box.height).toBeLessThanOrEqual(mediaBox.y + mediaBox.height + SLOP_PX);

      // The pick's frame height is the hero's minimum.
      const minHeight = width >= TABLET_MIN_WIDTH ? TABLET_MIN_HEIGHT : PHONE_MIN_HEIGHT;
      expect(heroBox.height).toBeGreaterThanOrEqual(minHeight - SLOP_PX);
    });

    test(`at ${width}px the facts row follows the h1, the CTAs work, nothing scrolls sideways`, async ({
      page,
      baseURL,
    }) => {
      const hero = await openHub(page, baseURL!, width);
      const heroBox = await hero.boundingBox();
      const h1Box = await hero.locator('h1').boundingBox();
      const factBox = await hero.locator('.nos-hero-facts').first().boundingBox();
      if (!heroBox || !h1Box || !factBox) throw new Error('hub hero, h1 or facts row has no box');

      // The facts row is inside the hero, after the h1.
      expect(factBox.y).toBeGreaterThanOrEqual(h1Box.y + h1Box.height - SLOP_PX);
      expect(factBox.y + factBox.height).toBeLessThanOrEqual(heroBox.y + heroBox.height + SLOP_PX);

      // The CTAs are visible, inside the viewport width, and are links.
      for (const name of [/tickets/i, /plan your visit/i]) {
        const cta = hero.getByRole('link', { name }).first();
        await expect(cta).toBeVisible();
        const ctaBox = await cta.boundingBox();
        if (!ctaBox) throw new Error(`CTA ${String(name)} has no box`);
        expect(ctaBox.x).toBeGreaterThanOrEqual(0);
        expect(ctaBox.x + ctaBox.width).toBeLessThanOrEqual(width + SLOP_PX);
      }

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
