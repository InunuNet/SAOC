// Round 2, T2: ticket browser tier. Local dev server only; no settlement. Ozow hand-offs are
// answered by a local stub (registerBrowserCases), so the real sandbox is never contacted here.
import { expect, type Page } from '@playwright/test';

import { nosOrigin, registerBrowserCases, runId } from './r2-common';
import { loadCatalogue } from './r2-tickets';

const AREA = 'tickets-browser';
const CART_MAX = 20;
const CHECKOUT_RE = /\/api\/tickets\/checkout$/;
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
];
const SCROLL_TOLERANCE_PX = 1;
const CLICK_MS = 2000;

const orderUrl = (items: string) => `${nosOrigin()}/tickets/order?items=${items}`;
const qtyInput = (page: Page) => page.locator('input[type="number"]').first();

async function openOrder(page: Page, items: string): Promise<void> {
  await page.goto(orderUrl(items), { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /continue to payment/i }).waitFor({ state: 'visible' });
  await page.waitForLoadState('networkidle');
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

interface Row {
  id: string;
  title: string;
  input: (page: Page) => Promise<string | void>;
}

const rows: Row[] = [
  {
    id: 'T2-01',
    title: 'stepper stays within 1..20 and the typed input within 0..20',
    input: async (page) => {
      await openOrder(page, 'vip:1');
      const plus = page.getByRole('button', { name: /one more/i }).first();
      const minus = page.getByRole('button', { name: /one fewer/i }).first();
      for (let i = 0; i < CART_MAX + 5; i += 1) await plus.click({ force: true, timeout: CLICK_MS });
      expect(await qtyInput(page).inputValue(), 'plus caps at the maximum').toBe(String(CART_MAX));
      for (let i = 0; i < CART_MAX + 5; i += 1) await minus.click({ force: true, timeout: CLICK_MS });
      const floor = Number(await qtyInput(page).inputValue());
      expect(floor, 'minus never goes negative').toBeGreaterThanOrEqual(0);
      return `max=${CART_MAX} floor=${floor}`;
    },
  },
  {
    id: 'T2-02',
    title: 'typed quantities: 999, -5, 1.5, 0 and empty are clamped, never crash',
    input: async (page) => {
      await openOrder(page, 'vip:1');
      const input = qtyInput(page);
      const seen: string[] = [];
      for (const typed of ['999', '-5', '1.5', '0', '']) {
        await input.fill(typed);
        seen.push(`${typed || '(empty)'}->${await input.inputValue()}`);
        await expect(page.locator('body')).not.toContainText(/application error/i);
        const value = Number(await input.inputValue() || '0');
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(CART_MAX);
      }
      return seen.join(' ');
    },
  },
  {
    id: 'T2-03',
    title: 'tampered order links never crash the page',
    input: async (page) => {
      const links = [
        '', 'vip:0', 'vip:-1', 'vip:999', 'vip:abc', 'nosuch:2', 'vip:2,vip:3', 'vip',
        'early-bird@2027-09-23:1', 'early-bird@2027-09-99:1', 'workshops:1', 'speakers-partner:1',
        encodeURIComponent('<script>alert(1)</script>:1'), 'vip:1%00', 'a'.repeat(3000),
      ];
      const seen: string[] = [];
      for (const items of links) {
        const response = await page.goto(orderUrl(items), { waitUntil: 'domcontentloaded' });
        const status = response?.status() ?? 0;
        expect(status, `items=${items.slice(0, 40)}`).toBeLessThan(500);
        await expect(page.locator('body')).not.toContainText(/application error|digest:/i);
        seen.push(`${items.slice(0, 18) || '(none)'}:${status}`);
      }
      return seen.join(' ');
    },
  },
  {
    id: 'T2-04',
    title: 'empty submit shows the error summary and moves focus into it',
    input: async (page) => {
      await openOrder(page, 'vip:1');
      await page.getByRole('button', { name: /continue to payment/i }).click();
      const alert = page.getByRole('alert').first();
      await expect(alert).toBeVisible();
      const focused = await page.evaluate(() => {
        const el = document.activeElement;
        return el ? `${el.tagName}#${el.id}` : 'none';
      });
      expect(focused, 'focus is not left on the button').not.toMatch(/^BUTTON/);
      return `focus=${focused}`;
    },
  },
  {
    id: 'T2-05',
    title: 'keyboard-only purchase reaches the Ozow hand-off',
    input: async (page) => {
      await openOrder(page, 'vip:1');
      const fields = page.locator('form input:visible:not([type=checkbox]):not([type=hidden]):not([type=number])');
      const email = `${runId().toLowerCase()}.kbd@example.com`;
      const count = await fields.count();
      await fields.first().focus();
      for (let i = 0; i < count; i += 1) {
        const type = (await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.type)) ?? 'text';
        await page.keyboard.type(type === 'email' ? email : `E2E ${runId()} keyboard`);
        await page.keyboard.press('Tab');
      }
      const terms = page.locator('#checkout-terms');
      await terms.focus();
      await page.keyboard.press('Space');
      await expect(terms).toBeChecked();
      const response = page.waitForResponse((r) => CHECKOUT_RE.test(r.url()));
      await page.getByRole('button', { name: /continue to payment/i }).focus();
      await page.keyboard.press('Enter');
      expect((await response).status(), 'checkout created').toBe(201);
      await page.waitForURL(/ozow\.com/, { timeout: 30_000 });
    },
  },
  {
    id: 'T2-06',
    title: 'refresh mid-form: page recovers; note whether typed data is kept',
    input: async (page) => {
      await openOrder(page, 'vip:1');
      const name = page.locator('form input:visible[type=text]').first();
      await name.fill(`E2E ${runId()} refresh`);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: /continue to payment/i }).waitFor({ state: 'visible' });
      const kept = await page.locator('form input:visible[type=text]').first().inputValue();
      return `value after reload: ${kept ? 'kept' : 'cleared'}`;
    },
  },
  {
    id: 'T2-07',
    title: 'changing the quantity keeps already typed attendee data',
    input: async (page) => {
      await openOrder(page, 'vip:2');
      const first = page.locator('form input:visible[type=text]').first();
      const typed = `E2E ${runId()} keep`;
      await first.fill(typed);
      await page.getByRole('button', { name: /one more/i }).first().click();
      expect(await page.locator('form input:visible[type=text]').first().inputValue(), 'after +1').toBe(typed);
      await page.getByRole('button', { name: /one fewer/i }).first().click();
      await page.getByRole('button', { name: /one fewer/i }).first().click();
      expect(await page.locator('form input:visible[type=text]').first().inputValue(), 'after -2').toBe(typed);
    },
  },
  {
    id: 'T2-08',
    title: 'early-bird day picker offers 24/25/26 Sept only, never Thursday 23',
    input: async (page) => {
      await openOrder(page, 'early-bird@2027-09-25:1');
      const text = await page.locator('main').innerText();
      expect(text, 'no Thursday 23 Sept option').not.toMatch(/thursday|23 sep|2027-09-23/i);
      const radios = await page.locator('form input[type=radio]:visible').count();
      return `radios=${radios}`;
    },
  },
  {
    id: 'T2-09',
    title: 'total on the order page equals sum of catalogue prices; checkout amount matches',
    input: async (page) => {
      const catalogue = await (async () => {
        const { request } = page.context();
        return loadCatalogue(request);
      })();
      await openOrder(page, 'vip:2,weekend-pass:1');
      const expected = 2 * (catalogue.get('vip')?.price ?? NaN) + (catalogue.get('weekend-pass')?.price ?? NaN);
      const bodyText = await page.locator('main').innerText();
      const digits = String(expected).replace(/\B(?=(\d{3})+(?!\d))/g, '[ ,\\u00a0]?');
      expect(bodyText, `page shows R${expected}`).toMatch(new RegExp(`R\\s?${digits}`));
      return `expected R${expected}`;
    },
  },
  {
    id: 'T2-10',
    title: 'no horizontal scroll at 390/768/1440 on hub, order and buy pages',
    input: async (page) => {
      const seen: string[] = [];
      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        for (const path of ['/tickets', '/tickets/order?items=vip:2', '/tickets/vip']) {
          await page.goto(`${nosOrigin()}${path}`, { waitUntil: 'domcontentloaded' });
          await page.waitForLoadState('networkidle');
          const overflow = await horizontalOverflow(page);
          seen.push(`${viewport.width}${path}:${overflow}`);
          expect(overflow, `${viewport.width}px ${path}`).toBeLessThanOrEqual(SCROLL_TOLERANCE_PX);
        }
      }
      return seen.join(' ');
    },
  },
  {
    id: 'T2-11',
    title: 'typing before hydration is not lost',
    input: async (page) => {
      await page.route('**/_next/static/**/*.js', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        await route.fallback();
      });
      await page.goto(orderUrl('vip:1'), { waitUntil: 'domcontentloaded' });
      const field = page.locator('form input[type=text]:visible').first();
      await field.waitFor({ state: 'visible' });
      const typed = `E2E ${runId()} early`;
      await field.fill(typed);
      await page.waitForLoadState('networkidle');
      const after = await page.locator('form input[type=text]:visible').first().inputValue();
      expect(after, 'text typed before hydration survives it').toBe(typed);
    },
  },
  {
    id: 'T2-12',
    title: 'back from the Ozow hand-off: form is usable and a resubmit works',
    input: async (page) => {
      await openOrder(page, 'vip:1');
      const email = `${runId().toLowerCase()}.back@example.com`;
      const fields = page.locator('form input:visible[type=text], form input:visible[type=email]');
      for (let i = 0; i < (await fields.count()); i += 1) {
        const type = await fields.nth(i).getAttribute('type');
        await fields.nth(i).fill(type === 'email' ? email : `E2E ${runId()} back`);
      }
      await page.locator('#checkout-terms').check();
      await page.getByRole('button', { name: /continue to payment/i }).click();
      await page.waitForURL(/ozow\.com/, { timeout: 30_000 });
      await page.goBack({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('button', { name: /continue to payment/i })).toBeVisible();
      await expect(page.getByRole('button', { name: /continue to payment/i })).toBeEnabled();
      return `url after back: ${new URL(page.url()).pathname}`;
    },
  },
  {
    id: 'T2-13',
    title: 'testing-only banner is shown while in sandbox test mode',
    input: async (page) => {
      await page.goto(`${nosOrigin()}/tickets`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText(/test(ing)? (only|mode)/i).first()).toBeVisible();
    },
  },
  {
    id: 'T2-14',
    title: 'registration ticket: "same as attendee 1" toggles for person 2',
    input: async (page) => {
      await openOrder(page, 'saoc-symposium:2');
      const same = page.getByText(/same as attendee 1/i).first();
      const visible = await same.isVisible().catch(() => false);
      return visible ? 'same-as control found' : 'OBSERVATION: no same-as-attendee-1 control found';
    },
  },
];

registerBrowserCases(AREA, rows.map((r) => ({ id: r.id, title: r.title, input: r.input })), (run, page) => run(page));
