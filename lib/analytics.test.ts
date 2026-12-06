import assert from 'node:assert/strict';
import { test } from 'node:test';

import { JSDOM } from 'jsdom';
import { act, Children, createElement, StrictMode, type ReactElement } from 'react';

import { GoogleAnalyticsGate } from '@/components/analytics/GoogleAnalytics';
import { GoogleAnalyticsTag } from '@/components/analytics/GoogleAnalyticsTag';
import {
  applyAnalyticsGate,
  createPageViewTracker,
  GA_MEASUREMENT_ID,
  type PageViewParams,
  gtagInlineScript,
  gtagLoaderSrc,
  publicAnalyticsPaths,
  sanitiseReferrer,
  shouldLoadAnalytics,
} from '@/lib/analytics';

const LIVE_HOSTS = ['saoc.co.za', 'www.saoc.co.za', 'nos.saoc.co.za'];

// Every route that has a form, a purchase, a payment, a token, a confirmation or a member gate,
// in internal and in NOS browser form, plus the non-public surfaces.
const EXCLUDED_PATHS = [
  '/admin',
  '/admin/login',
  '/Admin/settings',
  '/studio',
  '/studio/desk/event',
  '/door',
  '/door/scan',
  '/vsp',
  '/vsp/anything',
  '/contact',
  '/members',
  '/media-kit',
  '/events/submit',
  '/events/%73ubmit',
  '/events/ref-ABC123',
  '/events/ref123',
  '/events/order-1234567',
  '/events/a1b2c3d4e5f6',
  '/events/Spring%20Show',
  '/events/double--hyphen',
  '/societies/ref-ABC123',
  '/sponsors',
  '/national-show/sponsors',
  '/unsubscribe',
  '/newsletter/unsubscribe',
  '/tickets/vip',
  '/tickets/speakers-partner',
  '/tickets/confirmation',
  '/tickets/recover',
  '/tickets/order',
  '/tickets/cancelled',
  '/tickets/vip/extra',
  '/national-show/contact',
  '/national-show/media-kit',
  '/national-show/plant-entry/form',
  '/national-show/vendors/apply',
  '/national-show/vendors/register',
  '/national-show/vendors/payment',
  '/national-show/vendors/payment/status',
  '/national-show/vendors/photos',
  '/contact',
  '/plant-entry/form',
  '/vendors/apply',
  '/vendors/register',
  '/vendors/payment',
  '/vendors/payment/status',
  '/vendors/photos',
  '/some-cms-page',
];

test('loads on live public pages', () => {
  for (const host of [...LIVE_HOSTS, 'SAOC.co.za:443']) {
    for (const path of ['/', '/about', '/tickets', '/national-show/tickets', '/faq']) {
      assert.equal(shouldLoadAnalytics(host, path), true, `${host}${path}`);
    }
  }
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/societies/pretoria-orchid-society'), true);
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/events/spring-show'), true);
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/events/national-orchid-show-2027'), true);
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/events/refresher-workshop'), true);
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/archive/2024'), true);
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/national-show/archive/2024'), true);
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/about/'), true);
});

test('never loads on beta, dev or local hosts', () => {
  for (const host of [
    'beta.saoc.co.za',
    'beta.nos.saoc.co.za',
    'dev.saoc.co.za',
    'localhost',
    '127.0.0.1',
    'nos.localhost',
    'saoc.co.za.evil.example',
    'svc-abc.a.run.app',
    '',
  ]) {
    assert.equal(shouldLoadAnalytics(host, '/'), false, host);
  }
});

test('every excluded route loads nothing on every live host', () => {
  for (const host of LIVE_HOSTS) {
    for (const path of EXCLUDED_PATHS) {
      assert.equal(shouldLoadAnalytics(host, path), false, `${host}${path}`);
    }
  }
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/administration'), false);
});

test('the allowlist is exact, holds no form route and is in the PR body shape', () => {
  const allowed = publicAnalyticsPaths();
  assert.ok(allowed.includes('/') && allowed.includes('/faq') && allowed.includes('/tickets'));
  for (const path of allowed) {
    for (const bad of ['form', 'apply', 'register', 'payment', 'contact', 'confirmation']) {
      assert.ok(!path.includes(bad), path);
    }
  }
});

test('the tag carries the measurement ID, privacy settings and no linker', () => {
  assert.equal(GA_MEASUREMENT_ID, 'G-HY8N215P91');
  assert.ok(gtagLoaderSrc().endsWith('?id=G-HY8N215P91'));
  const script = gtagInlineScript();
  assert.ok(script.includes("gtag('config','G-HY8N215P91',{send_page_view:false,"));
  assert.ok(script.includes('allow_google_signals:false'));
  assert.ok(script.includes('allow_ad_personalization_signals:false'));
  assert.ok(!script.includes('linker') && !script.includes('cookie_domain'));
  assert.ok(!script.includes('location.href') && !script.includes('location.search'));
  assert.ok(!script.includes('location.hash'));
});

test('the rendered tag elements carry the measurement ID', () => {
  // next/script renders nothing on the server, so inspect the element tree the component returns.
  const tree = GoogleAnalyticsTag();
  const [loader, config] = Children.toArray(tree.props.children) as ReactElement<{
    src?: string;
    children?: string;
  }>[]; // cast: Children.toArray types its result as the generic ReactNode union
  assert.ok(loader.props.src?.includes('G-HY8N215P91'));
  assert.ok(config.props.children?.includes("gtag('config','G-HY8N215P91'"));
});

test('leaving the gate sets the opt-out flag and re-entering clears it', () => {
  const target: Record<string, unknown> = {};
  applyAnalyticsGate(target, true);
  assert.equal(target['ga-disable-G-HY8N215P91'], false);
  applyAnalyticsGate(target, false);
  assert.equal(target['ga-disable-G-HY8N215P91'], true);
  applyAnalyticsGate(target, true);
  assert.equal(target['ga-disable-G-HY8N215P91'], false);
});

test('referrer: same origin loses its query, cross origin is cut to the origin', () => {
  const origin = 'https://saoc.co.za';
  assert.equal(sanitiseReferrer('https://saoc.co.za/?ref=A&email=a@b.com#x', origin), `${origin}/`);
  assert.equal(sanitiseReferrer('https://saoc.co.za/about?t=1', origin), `${origin}/about`);
  assert.equal(sanitiseReferrer('https://nos.saoc.co.za/vendors/payment?token=T', origin), 'https://nos.saoc.co.za');
  assert.equal(sanitiseReferrer('https://www.google.com/search?q=secret', origin), 'https://www.google.com');
  assert.equal(sanitiseReferrer('', origin), '');
  assert.equal(sanitiseReferrer('not a url', origin), '');
});

test('tracker: sends per path change, skips the first, repeats and query-only changes', () => {
  const sent: PageViewParams[] = [];
  const tracker = createPageViewTracker((params) => sent.push(params));
  const at = (pathname: string) => ({ origin: 'https://nos.saoc.co.za', pathname });
  tracker.route(true, at('/'), 'Home'); // first view is the inline script's
  tracker.route(true, at('/'), 'Home'); // Strict Mode repeat
  assert.equal(sent.length, 0);
  tracker.route(true, at('/faq'), 'FAQ');
  tracker.route(true, at('/faq'), 'FAQ');
  assert.deepEqual(sent, [
    {
      page_location: 'https://nos.saoc.co.za/faq',
      page_referrer: 'https://nos.saoc.co.za/',
      page_title: 'FAQ',
    },
  ]);
});

test('tracker: a closed gate sends nothing and re-entering the same page counts again', () => {
  const sent: PageViewParams[] = [];
  const tracker = createPageViewTracker((params) => sent.push(params));
  const at = (pathname: string) => ({ origin: 'https://nos.saoc.co.za', pathname });
  tracker.route(true, at('/'), 'Home');
  tracker.route(false, at('/vendors/payment'), 'x');
  assert.equal(sent.length, 0);
  tracker.route(true, at('/'), 'Home');
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].page_referrer.includes('payment'));
});

// ---- Mounted component, stubbed gtag (jsdom + real React, Strict Mode) ----

type DataLayerEntry = unknown[];

interface Mounted {
  window: Window & { dataLayer?: IArguments[]; [key: string]: unknown };
  entries: () => DataLayerEntry[];
  pageViews: () => Record<string, string>[];
  render: (pathname: string) => Promise<void>;
  runInlineTag: () => void;
  unmount: () => Promise<void>;
}

async function mount(options: { url: string; referrer?: string; pathname: string }): Promise<Mounted> {
  const dom = new JSDOM('<!doctype html><title>Page</title><div id="root"></div>', {
    url: options.url,
    referrer: options.referrer,
    runScripts: 'outside-only',
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.window = dom.window;
  globals.document = dom.window.document;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root') as HTMLElement); // cast: the markup above defines it
  const win = dom.window as unknown as Mounted['window']; // cast: test-only view with gtag globals

  const render = async (pathname: string) => {
    await act(async () => {
      root.render(
        createElement(StrictMode, null, createElement(GoogleAnalyticsGate, { pathname })),
      );
    });
  };
  const entries = () => (win.dataLayer ?? []).map((args) => Array.from(args));
  return {
    window: win,
    entries,
    pageViews: () =>
      entries()
        .filter((entry) => entry[0] === 'event' && entry[1] === 'page_view')
        .map((entry) => entry[2] as Record<string, string>), // cast: gtag event params are string-valued here
    render,
    // Stands in for next/script's afterInteractive injection of the config script.
    runInlineTag: () => {
      dom.window.eval(gtagInlineScript());
    },
    unmount: async () => {
      await act(async () => root.unmount());
    },
  };
}

test('mounted: an excluded route renders no tag and sends nothing', async () => {
  for (const path of ['/tickets/vip', '/contact', '/members', '/admin', '/tickets/confirmation']) {
    const page = await mount({ url: `https://saoc.co.za${path}?ref=ABC123`, pathname: path });
    await page.render(path);
    assert.equal(page.window.document.querySelectorAll('script').length, 0, path);
    assert.deepEqual(page.entries(), [], path);
    assert.equal(page.window['ga-disable-G-HY8N215P91'], true, path);
    await page.unmount();
  }
});

test('mounted: beta host renders no tag', async () => {
  const page = await mount({ url: 'https://beta.saoc.co.za/about', pathname: '/about' });
  await page.render('/about');
  assert.equal(page.window.document.querySelectorAll('script').length, 0);
  await page.unmount();
});

test('mounted: one page_view on load under Strict Mode, one per path change, none for a query', async () => {
  const page = await mount({
    url: 'https://saoc.co.za/about?ref=ABC123&email=a@b.com#frag',
    referrer: 'https://saoc.co.za/?ref=ABC123&email=a@b.com',
    pathname: '/about',
  });
  await page.render('/about');
  assert.equal(page.window['ga-disable-G-HY8N215P91'], false);
  page.runInlineTag();

  assert.equal(page.pageViews().length, 1); // exactly once on load
  const first = page.pageViews()[0];
  assert.equal(first.page_location, 'https://saoc.co.za/about');
  assert.equal(first.page_referrer, 'https://saoc.co.za/');
  const config = page.entries().find((entry) => entry[0] === 'config');
  assert.ok(config);
  const configParams = config[2] as Record<string, unknown>; // cast: gtag config params
  assert.equal(configParams.page_location, 'https://saoc.co.za/about');
  assert.equal(configParams.page_referrer, 'https://saoc.co.za/');
  assert.equal(configParams.allow_google_signals, false);
  assert.equal(configParams.allow_ad_personalization_signals, false);

  page.window.history.pushState({}, '', '/events?filter=orchids&email=a@b.com');
  await page.render('/events');
  assert.equal(page.pageViews().length, 2);
  const second = page.pageViews()[1];
  assert.equal(second.page_location, 'https://saoc.co.za/events');
  assert.equal(second.page_referrer, 'https://saoc.co.za/about');

  page.window.history.pushState({}, '', '/events?filter=hybrids'); // query-only change
  await page.render('/events');
  assert.equal(page.pageViews().length, 2);

  for (const view of page.pageViews()) {
    assert.ok(!/[?#@]/.test(view.page_location) && !/[?#@]/.test(view.page_referrer));
  }
  const set = page.entries().filter((entry) => entry[0] === 'set');
  for (const entry of set) assert.ok(!JSON.stringify(entry).includes('?'));
  await page.unmount();
});

test('mounted: a cross-origin referrer reaches GA as its origin only', async () => {
  const page = await mount({
    url: 'https://nos.saoc.co.za/faq?x=1',
    referrer: 'https://www.google.com/search?q=orchid+show',
    pathname: '/faq',
  });
  await page.render('/faq');
  page.runInlineTag();
  assert.equal(page.pageViews()[0].page_referrer, 'https://www.google.com');
  await page.unmount();
});

test('mounted: navigating into an excluded page switches sending off and sends no page_view', async () => {
  const page = await mount({ url: 'https://saoc.co.za/about', pathname: '/about' });
  await page.render('/about');
  page.runInlineTag();
  assert.equal(page.pageViews().length, 1);

  page.window.history.pushState({}, '', '/tickets/vip?ref=ABC123');
  await page.render('/tickets/vip');
  assert.equal(page.window['ga-disable-G-HY8N215P91'], true);
  assert.equal(page.pageViews().length, 1);
  await page.unmount();
});
