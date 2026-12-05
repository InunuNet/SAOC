// =============================================================
// SAOC — e2e/utils/site-urls.ts
// Mission nos-site-split F3 — the two sites in one dev server. The SAOC site is the Playwright
// `baseURL` (http://localhost:<port>); the National Orchid Show is the same server reached through
// the NOS host (http://nos.localhost:<port>), which Chromium and Node resolve to loopback and the
// proxy serves as the NOS site, at clean paths (`/faq`, not `/national-show/faq`).
// =============================================================
import { expect, type APIRequestContext } from '@playwright/test';

import { nosPath } from '@/lib/nos-paths';

/** The NOS origin for a SAOC `baseURL` on the same dev server. */
export function nosBase(baseURL: string): string {
  const { port } = new URL(baseURL);
  return `http://nos.localhost:${port}`;
}

/** The URL to open for a show-internal href (`/national-show/faq`, `/tickets/x`) on the NOS host. */
export function nosHref(baseURL: string, href: string): string {
  return `${nosBase(baseURL)}${nosPath(href)}`;
}

/**
 * The accessible name of a link that opens in a new tab: its label plus the hidden
 * "(opens in a new tab)" cue (lib/link-target.ts). Anchored at both ends, so a longer name that
 * merely starts with the label (e.g. "National Orchid Show - Western Cape 2027") does not match.
 */
export function newTabName(label: string): RegExp {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}(?:\\s*\\(opens in a new tab\\))?$`);
}

/**
 * Follow a cross-site hop the way a browser does, one step at a time, and assert the contract:
 * the hop (resolved against the page it was rendered on) answers 308 with a Location on the
 * expected origin, path and query kept, and that Location answers 200. Returns the Location.
 */
export async function expectHopFollows(
  request: APIRequestContext,
  pageUrl: string,
  href: string,
  expected: { origin: string; pathname: string; search?: string },
): Promise<string> {
  const hop = new URL(href, pageUrl).toString();
  const first = await request.get(hop, { maxRedirects: 0 });
  expect(first.status(), `${hop} must answer 308, got ${first.status()}`).toBe(308);
  const location = first.headers()['location'] ?? '';
  const target = new URL(location, hop);
  expect(target.origin, `${hop} redirected to the wrong origin: ${location}`).toBe(expected.origin);
  expect(target.pathname, `${hop} lost its path: ${location}`).toBe(expected.pathname);
  expect(target.search, `${hop} lost its query: ${location}`).toBe(expected.search ?? '');
  const landed = await request.get(target.toString(), { maxRedirects: 0 });
  expect(landed.status(), `${target} must answer 200, got ${landed.status()}`).toBe(200);
  return target.toString();
}

/** True for a link that leaves the current site: an absolute URL or a cross-site hop (/go/<site>/...). */
export function isAbsolute(href: string): boolean {
  return /^https?:\/\//.test(href) || /^\/go\/(saoc|nos)(\/|$)/.test(href);
}
