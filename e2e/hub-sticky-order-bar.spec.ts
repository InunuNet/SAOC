// =============================================================
// SAOC — e2e/hub-sticky-order-bar.spec.ts
// NOS Design TH-R1, QA round 4 (R4-P2): the tickets hub's sticky order bar must never cover the
// footer. It shows while the in-flow order bar is not yet fully in view and hides once that bar is
// in view or passed, from geometry alone, so a one-step jump (scrollTo, a fragment link) lands on
// the right state in both directions. The bars under test are the real HubOrderBar, rendered by
// the fixture route /ticket-fixtures/hub-order (needs TICKET_FIXTURES=1).
// =============================================================
import { expect, test, type Locator, type Page } from '@playwright/test';

const FIXTURE = '/ticket-fixtures/hub-order';
const VIEWPORTS = [
  { label: '1280', width: 1280, height: 800 },
  { label: '390', width: 390, height: 844 },
];

const sticky = (page: Page) => page.locator('[data-hub-order-sticky]');
const inFlowBar = (page: Page) => page.locator('[data-catalogue-total]');

// An instant jump: the page may set smooth scrolling, which would walk through the middle states.
const jumpTo = (page: Page, top: number) =>
  page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), top);

const jumpToBottom = (page: Page) =>
  page.evaluate(() =>
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
  );

/** True when the element at the centre of `target` is `target` itself (nothing covers it). */
async function isUncovered(target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return hit === el || el.contains(hit);
  });
}

for (const { label, width, height } of VIEWPORTS) {
  test.describe(`hub sticky order bar at ${label}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(FIXTURE);
      const add = page.locator('[data-fixture-add]');
      await expect(add).toBeVisible({ timeout: 45_000 }); // first hit compiles the route
      await add.click();
      await expect(page.locator('[data-hub-order-total]')).toHaveText(/100/);
    });

    test('shows with a total above 0 while the in-flow bar is below the fold', async ({ page }) => {
      await expect(sticky(page)).toHaveAttribute('data-shown', '');
      await jumpTo(page, 800);
      await expect(sticky(page)).toHaveAttribute('data-shown', '');
    });

    test('hides once the in-flow bar is fully in view', async ({ page }) => {
      await inFlowBar(page).evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await expect(sticky(page)).not.toHaveAttribute('data-shown', '');
      await expect(sticky(page)).toHaveAttribute('aria-hidden', 'true');
    });

    test('a one-step jump to the bottom hides it and the last footer link is uncovered', async ({
      page,
    }) => {
      await jumpToBottom(page);
      await expect(sticky(page)).not.toHaveAttribute('data-shown', '');
      expect(await isUncovered(page.locator('[data-fixture-legal]'))).toBe(true);
    });

    test('a fragment jump into the footer hides it and leaves the link uncovered', async ({
      page,
    }) => {
      await page.locator('[data-fixture-jump]').click();
      await page.locator('[data-fixture-legal]').scrollIntoViewIfNeeded();
      await expect(sticky(page)).not.toHaveAttribute('data-shown', '');
      expect(await isUncovered(page.locator('[data-fixture-legal]'))).toBe(true);
    });

    test('the reverse jump to the top shows it again', async ({ page }) => {
      await jumpToBottom(page);
      await expect(sticky(page)).not.toHaveAttribute('data-shown', '');
      await jumpTo(page, 0);
      await expect(sticky(page)).toHaveAttribute('data-shown', '');
    });
  });
}
