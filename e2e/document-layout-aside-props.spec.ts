// =============================================================
// SAOC — e2e/document-layout-aside-props.spec.ts
// DocumentLayout's opt-in aside prop (asideFirst), off by default. The markup half renders the
// component with an AsideCard on the server and proves the default output order and that asideFirst
// adds only its layout class and moves the aside before the prose in the DOM, so visual and focus
// order agree. The rendered half measures the CSS on a real page (/sponsors, content aside): the
// layout is swapped for the component's own server-rendered markup where DOM order matters.
// =============================================================
import { execFileSync } from 'node:child_process';

import { expect, test, type Page } from '@playwright/test';

const CARD =
  '<aside data-aside-card="" data-doc-aside="" data-doc-aside-kind="content" data-aside-fits="false" data-aside-overflow="false" class="aside-card" aria-labelledby="aside-test-card">' +
  '<h2 id="aside-test-card" class="aside-card-title">Test card</h2>' +
  '<div class="aside-card-prose" data-aside-slot="prose"><p>aside</p></div></aside>';

function markup(props: Record<string, boolean>): string {
  const args = ['e2e/support/render-document-layout.tsx', JSON.stringify(props)];
  return execFileSync('node_modules/.bin/tsx', args, { encoding: 'utf8' });
}

test.describe('DocumentLayout aside props: markup', () => {
  test('default render puts the card after the prose', () => {
    const expected =
      '<div data-doc-layout="true" class="doc-layout saoc-container"><div data-doc-main="true">body</div>' +
      CARD +
      '</div>';
    expect(markup({})).toBe(expected);
    expect(markup({ asideFirst: false })).toBe(expected);
  });

  test('asideFirst adds its layout class and renders the aside before main', () => {
    expect(markup({ asideFirst: true })).toBe(
      '<div data-doc-layout="true" class="doc-layout saoc-container doc-layout--aside-first">' +
        CARD +
        '<div data-doc-main="true">body</div></div>'
    );
  });
});

async function sponsors(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/sponsors');
  return page.evaluate(
    () => {
      const layout = document.querySelector('[data-doc-layout]') as HTMLElement;
      const aside = layout.querySelector(':scope > [data-doc-aside]') as HTMLElement;
      const main = layout.querySelector(':scope > [data-doc-main]') as HTMLElement;
      const cs = getComputedStyle(aside);
      const a = aside.getBoundingClientRect();
      const m = main.getBoundingClientRect();
      return {
        asideTop: a.top,
        mainTop: m.top,
        asideLeft: a.left,
        mainRight: m.right,
        asideWidth: a.width,
        position: cs.position,
      };
    }
  );
}

// Swaps /sponsors' layout for DocumentLayout's own markup (one link in the aside, one in the body).
async function injected(page: Page, width: number, props: Record<string, boolean>) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/sponsors');
  const html = markup({ ...props, links: true });
  return page.evaluate((html) => {
    const old = document.querySelector('[data-doc-layout]') as HTMLElement;
    old.outerHTML = html;
    const layout = document.querySelector('[data-doc-layout]') as HTMLElement;
    const aside = layout.querySelector(':scope > [data-doc-aside]') as HTMLElement;
    const main = layout.querySelector(':scope > [data-doc-main]') as HTMLElement;
    const a = aside.getBoundingClientRect();
    const m = main.getBoundingClientRect();
    const cs = getComputedStyle(aside);
    return {
      asideTop: a.top,
      mainTop: m.top,
      asideLeft: a.left,
      mainRight: m.right,
      asideWidth: a.width,
      position: cs.position,
    };
  }, html);
}

test.describe('DocumentLayout aside props: rendered', () => {
  test('default: aside after the prose below 1024, sticky from 1024', async ({ page }) => {
    const narrow = await sponsors(page, 800);
    expect(narrow.asideTop).toBeGreaterThan(narrow.mainTop);
    const wide = await sponsors(page, 1440);
    expect(wide.asideLeft).toBeGreaterThanOrEqual(wide.mainRight);
    expect(wide.position).toBe('sticky');
  });

  test('asideFirst: aside above the prose below 1024, right column from 1024', async ({
    page,
  }) => {
    const narrow = await injected(page, 800, { asideFirst: true });
    expect(narrow.asideTop).toBeLessThan(narrow.mainTop);
    const wide = await injected(page, 1440, { asideFirst: true });
    expect(wide.asideLeft).toBeGreaterThanOrEqual(wide.mainRight);
    expect(wide.position).toBe('sticky');
  });

  test('asideFirst: Tab reaches the aside before the prose at 800 (focus order matches what is seen)', async ({
    page,
  }) => {
    await injected(page, 800, { asideFirst: true });
    await page.evaluate(() =>
      (
        document.querySelector('[data-doc-layout]') as HTMLElement
      ).previousElementSibling?.setAttribute('tabindex', '-1')
    );
    await page.evaluate(() =>
      (
        (document.querySelector('[data-doc-layout]') as HTMLElement)
          .previousElementSibling as HTMLElement | null
      )?.focus()
    );
    const order: string[] = [];
    for (let i = 0; i < 40 && order.length < 2; i++) {
      await page.keyboard.press('Tab');
      const href = await page.evaluate(() => document.activeElement?.getAttribute('href') ?? '');
      if ((href === '#aside-link' || href === '#body-link') && !order.includes(href))
        order.push(href);
    }
    expect(order).toEqual(['#aside-link', '#body-link']);
  });
});
