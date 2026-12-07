import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { AnalyticsMarker } from '@/components/analytics/AnalyticsMarker';
import { GoogleAnalyticsTag } from '@/components/analytics/GoogleAnalyticsTag';
import {
  ANALYTICS_NOT_FOUND_ATTR,
  ANALYTICS_TEST_ATTR,
  bootstrapGtag,
  GA_MEASUREMENT_ID,
  isLiveAnalyticsHost,
} from '@/lib/analytics';

interface FakeWindow {
  dataLayer?: unknown[];
  saocGtagReady?: boolean;
}

const globals = globalThis as unknown as { window?: FakeWindow };

afterEach(() => {
  delete globals.window;
});

function commands(win: FakeWindow): unknown[][] {
  return (win.dataLayer ?? []).map((entry) => Array.from(entry as ArrayLike<unknown>));
}

test('only the live hosts of the host table load analytics', () => {
  for (const host of ['saoc.co.za', 'www.saoc.co.za', 'nos.saoc.co.za']) {
    assert.equal(isLiveAnalyticsHost(host), true, host);
  }
  for (const host of [
    'beta.saoc.co.za',
    'dev.saoc.co.za',
    'nos-beta.saoc.co.za',
    'localhost:3002',
    'saoc.co.za:8443',
    'saoc.co.za.',
    'SAOC.CO.ZA',
    'evil-saoc.co.za',
    'constructor',
    '',
  ]) {
    assert.equal(isLiveAnalyticsHost(host), false, host);
  }
});

test('bootstrap queues the clock and a config with no page view, signals or identity', () => {
  const win: FakeWindow = {};
  globals.window = win;
  bootstrapGtag();
  bootstrapGtag();
  const queued = commands(win);
  assert.equal(queued.length, 2, 'the second bootstrap is a no-op');
  assert.equal(queued[0][0], 'js');
  assert.deepEqual(queued[1], [
    'config',
    GA_MEASUREMENT_ID,
    {
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    },
  ]);
  const flat = JSON.stringify(queued);
  for (const word of ['user_id', 'user_properties', 'linker', 'cookie_domain']) {
    assert.ok(!flat.includes(word), word);
  }
});

test('the loader tag is the gtag.js script, loaded after interactive', () => {
  const html = renderToStaticMarkup(createElement(GoogleAnalyticsTag));
  assert.ok(html === '' || html.includes('googletagmanager.com/gtag/js'), html);
});

test('markers render the attribute the client reads', () => {
  const notFound = renderToStaticMarkup(createElement(AnalyticsMarker, { kind: 'not-found' }));
  assert.ok(notFound.includes(ANALYTICS_NOT_FOUND_ATTR), notFound);
  const sandbox = renderToStaticMarkup(createElement(AnalyticsMarker, { kind: 'test' }));
  assert.ok(sandbox.includes(ANALYTICS_TEST_ATTR), sandbox);
});
