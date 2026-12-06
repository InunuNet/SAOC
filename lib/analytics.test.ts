import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { JSDOM } from 'jsdom';
import { act, Children, createElement, StrictMode, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { AnalyticsMarker } from '@/components/analytics/AnalyticsMarker';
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

const SAOC_HOSTS = ['saoc.co.za', 'www.saoc.co.za'];
const LIVE_HOSTS = [...SAOC_HOSTS, 'nos.saoc.co.za'];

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
  for (const host of SAOC_HOSTS) {
    for (const path of ['/', '/about', '/judging', '/events', '/privacy', '/about/']) {
      assert.equal(shouldLoadAnalytics(host, path), true, `${host}${path}`);
    }
  }
  for (const path of ['/', '/about', '/tickets', '/faq', '/programme', '/privacy']) {
    assert.equal(shouldLoadAnalytics('nos.saoc.co.za', path), true, path);
  }
  // Dynamic record routes load only when the page rendered its "allow" marker (record found).
  for (const path of [
    '/societies/pretoria-orchid-society',
    '/events/spring-show',
    '/events/national-orchid-show-2027',
    '/events/refresher-workshop',
  ]) {
    assert.equal(shouldLoadAnalytics('saoc.co.za', path, 'allow'), true, path);
  }
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/archive/2024', 'allow'), true);
});

test('a host must equal a canonical live host exactly: no dot, port or capitals', () => {
  for (const host of [
    'saoc.co.za.',
    'nos.saoc.co.za.',
    'SAOC.CO.ZA',
    'SAOC.co.za',
    'saoc.co.za:8443',
    'nos.saoc.co.za:8443',
    'saoc.co.za:3000',
    ' saoc.co.za',
    'saoc.co.za ',
  ]) {
    assert.equal(shouldLoadAnalytics(host, '/'), false, JSON.stringify(host));
  }
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/'), true);
});

test('the allowlist is per host: a path loads only where its host serves it', () => {
  for (const host of SAOC_HOSTS) {
    for (const path of ['/programme', '/faq', '/tickets', '/national-show/tickets', '/archive']) {
      assert.equal(shouldLoadAnalytics(host, path), false, `${host}${path}`);
    }
    assert.equal(shouldLoadAnalytics(host, '/archive/2024', 'allow'), false);
    assert.equal(shouldLoadAnalytics(host, '/national-show/archive/2024', 'allow'), false);
  }
  for (const path of ['/societies', '/events', '/judging', '/memorandum-of-incorporation']) {
    assert.equal(shouldLoadAnalytics('nos.saoc.co.za', path), false, path);
  }
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/events/spring-show', 'allow'), false);
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/archive/2024'), false);
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/archive/2024', 'allow'), true);
});

test('a record route without the server marker loads nothing, whatever the slug', () => {
  for (const path of [
    '/events/booking-x7p9q2m4k8', // passes the slug shape, but the lookup finds nothing: a 404
    '/events/spring-show',
    '/societies/pretoria-orchid-society',
    '/archive/1999',
    '/national-show/archive/1999',
  ]) {
    assert.equal(shouldLoadAnalytics('saoc.co.za', path), false, path);
    assert.equal(shouldLoadAnalytics('saoc.co.za', path, 'block'), false, path);
  }
});

test('the not-found marker blocks every path, including an allowlisted one', () => {
  for (const path of ['/', '/about', '/events', '/events/spring-show', '/tickets']) {
    assert.equal(shouldLoadAnalytics('saoc.co.za', path, 'block'), false, path);
  }
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/about', 'allow'), true);
  assert.equal(shouldLoadAnalytics('beta.saoc.co.za', '/events/spring-show', 'allow'), false);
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

test('referrer: a same-origin non-allowlisted or record path is cut to the origin', () => {
  const origin = 'https://saoc.co.za';
  assert.equal(sanitiseReferrer('https://saoc.co.za/events/booking-x7p9q2m4k8', origin), origin);
  assert.equal(sanitiseReferrer('https://saoc.co.za/events/spring-show', origin), origin);
  assert.equal(sanitiseReferrer('https://saoc.co.za/societies/pretoria', origin), origin);
  assert.equal(sanitiseReferrer('https://saoc.co.za/admin/orders', origin), origin);
  assert.equal(sanitiseReferrer('https://saoc.co.za/about', origin), `${origin}/about`);
});

test('referrer: matched against its own host list, /programme is NOS only', () => {
  const saoc = 'https://saoc.co.za';
  const nos = 'https://nos.saoc.co.za';
  assert.equal(sanitiseReferrer('https://saoc.co.za/programme', saoc), saoc);
  assert.equal(sanitiseReferrer('https://www.saoc.co.za/programme', 'https://www.saoc.co.za'), 'https://www.saoc.co.za');
  assert.equal(sanitiseReferrer('https://nos.saoc.co.za/programme', nos), `${nos}/programme`);
  assert.equal(sanitiseReferrer('https://nos.saoc.co.za/judging', nos), nos);
  assert.equal(sanitiseReferrer('https://saoc.co.za/about', saoc), `${saoc}/about`);
  assert.equal(sanitiseReferrer('https://nos.saoc.co.za/about', nos), `${nos}/about`);
  assert.equal(sanitiseReferrer('https://unknown.example/about', 'https://unknown.example'), 'https://unknown.example');
});

test('referrer: the canonical allowlisted path is sent, never the visitor spelling', () => {
  const origin = 'https://saoc.co.za';
  assert.equal(sanitiseReferrer('https://saoc.co.za/ABOUT', origin), `${origin}/about`);
  assert.equal(sanitiseReferrer('https://saoc.co.za/About/?x=1', origin), `${origin}/about`);
  assert.equal(sanitiseReferrer('https://saoc.co.za/ADMIN', origin), origin);
});

test('tracker: a record page is never sent on as the next page referrer path', () => {
  const sent: PageViewParams[] = [];
  const tracker = createPageViewTracker((params) => sent.push(params));
  const at = (pathname: string) => ({ origin: 'https://saoc.co.za', pathname });
  tracker.route(true, at('/about'), 'About');
  tracker.route(true, at('/events/spring-show'), 'Event');
  tracker.route(true, at('/about'), 'About');
  assert.equal(sent[0].page_referrer, 'https://saoc.co.za/about');
  assert.equal(sent[1].page_referrer, 'https://saoc.co.za');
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

test('the marker renders the attribute and every not-found and record page carries one', () => {
  assert.ok(
    renderToStaticMarkup(createElement(AnalyticsMarker, { kind: 'block' })).includes(
      'data-analytics="block"',
    ),
  );
  const root = join(__dirname, '..');
  const expectations: [string, string][] = [
    ['components/site-chrome/SaocNotFound.tsx', 'kind="block"'],
    ['app/(nos)/national-show/not-found.tsx', 'kind="block"'],
    ['app/(marketing)/events/[slug]/page.tsx', 'kind="allow"'],
    ['app/(marketing)/societies/[slug]/page.tsx', 'kind="allow"'],
    ['app/(nos)/national-show/archive/[year]/page.tsx', 'kind="allow"'],
  ];
  for (const [file, kind] of expectations) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.ok(source.includes(`<AnalyticsMarker ${kind}`), file);
  }
});

// ---- Mounted component, stubbed gtag (jsdom + real React, Strict Mode) ----

type DataLayerEntry = unknown[];

interface Mounted {
  window: Window & { dataLayer?: IArguments[]; [key: string]: unknown };
  entries: () => DataLayerEntry[];
  pageViews: () => Record<string, string>[];
  render: (pathname: string) => Promise<void>;
  // Stands in for the page the server rendered: its AnalyticsMarker, or none.
  setMarker: (kind: 'allow' | 'block' | null) => void;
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
  globals.MutationObserver = dom.window.MutationObserver;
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
    setMarker: (kind) => {
      dom.window.document.querySelectorAll('[data-analytics]').forEach((el) => el.remove());
      if (kind === null) return;
      const marker = dom.window.document.createElement('span');
      marker.setAttribute('data-analytics', kind);
      dom.window.document.body.append(marker);
    },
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

test('mounted: a reference-like slug that does not exist (404) loads nothing', async () => {
  const path = '/events/booking-x7p9q2m4k8';
  for (const marker of ['block', null] as const) {
    const page = await mount({ url: `https://saoc.co.za${path}`, pathname: path });
    page.setMarker(marker);
    await page.render(path);
    assert.equal(page.window.document.querySelectorAll('script').length, 0, String(marker));
    assert.deepEqual(page.entries(), []);
    assert.equal(page.window['ga-disable-G-HY8N215P91'], true);
    await page.unmount();
  }
});

test('mounted: a real record page (allow marker) loads and sends one page_view', async () => {
  const page = await mount({ url: 'https://saoc.co.za/events/spring-show', pathname: '/events/spring-show' });
  page.setMarker('allow');
  await page.render('/events/spring-show');
  assert.equal(page.window['ga-disable-G-HY8N215P91'], false);
  page.runInlineTag();
  assert.equal(page.pageViews().length, 1);
  assert.equal(page.pageViews()[0].page_location, 'https://saoc.co.za/events/spring-show');
  await page.unmount();
});

test('mounted: navigating from a real record to a 404 on an allowlisted prefix sends nothing', async () => {
  const page = await mount({ url: 'https://saoc.co.za/events/spring-show', pathname: '/events/spring-show' });
  page.setMarker('allow');
  await page.render('/events/spring-show');
  page.runInlineTag();
  assert.equal(page.pageViews().length, 1);

  page.window.history.pushState({}, '', '/events/no-such-event');
  page.setMarker('block'); // the not-found page replaces the record page in the same commit
  await page.render('/events/no-such-event');
  assert.equal(page.window['ga-disable-G-HY8N215P91'], true);
  assert.equal(page.pageViews().length, 1);
  await page.unmount();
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

test('mounted: a hard navigation from a 404 ref-like path sends the origin only', async () => {
  const page = await mount({
    url: 'https://saoc.co.za/about',
    referrer: 'https://saoc.co.za/events/booking-x7p9q2m4k8?x=1',
    pathname: '/about',
  });
  await page.render('/about');
  page.runInlineTag();
  assert.equal(page.pageViews()[0].page_referrer, 'https://saoc.co.za');
  await page.unmount();
});

test('mounted: /ABOUT as referrer and as location reach GA in canonical form', async () => {
  const page = await mount({
    url: 'https://saoc.co.za/CONTACT/',
    referrer: 'https://saoc.co.za/ABOUT',
    pathname: '/CONTACT/',
  });
  await page.render('/CONTACT/');
  page.runInlineTag();
  const view = page.pageViews()[0];
  assert.equal(view.page_referrer, 'https://saoc.co.za/about');
  assert.equal(view.page_location, 'https://saoc.co.za/contact');
  await page.unmount();
});

// A browser lower-cases location.hostname itself, so only the trailing dot can reach the page.
test('mounted: a non-default port loads nothing, via location.host', async () => {
  const page = await mount({
    url: 'https://saoc.co.za:8443/about',
    referrer: 'https://saoc.co.za:8443/about',
    pathname: '/about',
  });
  await page.render('/about');
  assert.equal(page.window.location.host, 'saoc.co.za:8443');
  assert.equal(page.window['ga-disable-G-HY8N215P91'], true);
  assert.equal(page.pageViews().length, 0);
  await page.unmount();
});

test('mounted: a trailing-dot host loads nothing, in the gate and the tag', async () => {
  for (const url of ['https://saoc.co.za./about', 'https://nos.saoc.co.za./faq']) {
    const page = await mount({ url, referrer: 'https://saoc.co.za/about', pathname: '/about' });
    await page.render('/about');
    assert.equal(page.window['ga-disable-G-HY8N215P91'], true, url);
    assert.equal(page.pageViews().length, 0, url);
    await page.unmount();
  }
});

test('the inline script and the SPA tracker give identical referrers', async () => {
  const cases: Array<[string, string, string]> = [
    ['https://saoc.co.za', '/about', 'https://saoc.co.za/ABOUT/?x=1'],
    ['https://saoc.co.za', '/about', 'https://saoc.co.za/programme'],
    ['https://saoc.co.za', '/about', 'https://saoc.co.za/events/spring-show'],
    ['https://www.saoc.co.za', '/about', 'https://www.saoc.co.za/judging'],
    ['https://nos.saoc.co.za', '/faq', 'https://nos.saoc.co.za/programme'],
    ['https://nos.saoc.co.za', '/faq', 'https://nos.saoc.co.za/judging'],
    ['https://nos.saoc.co.za', '/faq', 'https://nos.saoc.co.za/archive/2024'],
    ['https://nos.saoc.co.za', '/faq', 'https://saoc.co.za/about'],
    ['https://saoc.co.za', '/about', 'https://www.google.com/search?q=x'],
  ];
  for (const [origin, pathname, referrer] of cases) {
    const page = await mount({ url: `${origin}${pathname}`, referrer, pathname });
    await page.render(pathname);
    page.runInlineTag();
    const inline = page.pageViews()[0].page_referrer;
    await page.unmount();

    const sent: PageViewParams[] = [];
    const tracker = createPageViewTracker((params) => sent.push(params));
    const before = new URL(referrer);
    tracker.route(true, { origin: before.origin, pathname: before.pathname }, 't');
    tracker.route(true, { origin: before.origin, pathname: '/zzz-next' }, 't');
    const spa = sent[0].page_referrer;
    assert.equal(spa, sanitiseReferrer(referrer, origin === before.origin ? origin : before.origin));
    if (before.origin === origin) assert.equal(inline, spa, referrer);
    assert.equal(inline, sanitiseReferrer(referrer, origin), referrer);
  }
});

test('mounted: the inline script matches /programme per host', async () => {
  const onSaoc = await mount({
    url: 'https://saoc.co.za/about',
    referrer: 'https://saoc.co.za/programme',
    pathname: '/about',
  });
  await onSaoc.render('/about');
  onSaoc.runInlineTag();
  assert.equal(onSaoc.pageViews()[0].page_referrer, 'https://saoc.co.za');
  await onSaoc.unmount();

  const onNos = await mount({
    url: 'https://nos.saoc.co.za/faq',
    referrer: 'https://nos.saoc.co.za/programme',
    pathname: '/faq',
  });
  await onNos.render('/faq');
  onNos.runInlineTag();
  assert.equal(onNos.pageViews()[0].page_referrer, 'https://nos.saoc.co.za/programme');
  await onNos.unmount();
});

test('mounted: a hard navigation from /about keeps the path as referrer', async () => {
  const page = await mount({
    url: 'https://saoc.co.za/contact',
    referrer: 'https://saoc.co.za/about?x=1',
    pathname: '/contact',
  });
  await page.render('/contact');
  page.runInlineTag();
  assert.equal(page.pageViews()[0].page_referrer, 'https://saoc.co.za/about');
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
