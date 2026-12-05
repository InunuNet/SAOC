import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Children, type ReactElement } from 'react';

import { GoogleAnalyticsTag } from '@/components/analytics/GoogleAnalyticsTag';
import {
  applyAnalyticsGate,
  createPageViewTracker,
  GA_MEASUREMENT_ID,
  type PageViewParams,
  gtagInlineScript,
  gtagLoaderSrc,
  shouldLoadAnalytics,
} from '@/lib/analytics';

test('loads on live public pages', () => {
  for (const host of ['saoc.co.za', 'www.saoc.co.za', 'nos.saoc.co.za', 'SAOC.co.za:443']) {
    assert.equal(shouldLoadAnalytics(host, '/'), true, host);
    assert.equal(shouldLoadAnalytics(host, '/national-show/tickets'), true, host);
  }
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

test('never loads on admin, studio or door paths', () => {
  for (const path of [
    '/admin',
    '/admin/login',
    '/admin/door',
    '/Admin/settings',
    '/studio',
    '/studio/desk/event',
    '/door',
    '/door/scan',
  ]) {
    assert.equal(shouldLoadAnalytics('saoc.co.za', path), false, path);
  }
  assert.equal(shouldLoadAnalytics('saoc.co.za', '/administration'), true);
});

test('the tag carries the measurement ID with the default config (no linker)', () => {
  assert.equal(GA_MEASUREMENT_ID, 'G-HY8N215P91');
  assert.ok(gtagLoaderSrc().endsWith('?id=G-HY8N215P91'));
  const script = gtagInlineScript();
  assert.ok(script.includes("gtag('config','G-HY8N215P91',"));
  assert.ok(!script.includes('linker'));
  assert.ok(!script.includes('cookie_domain'));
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

test('pages whose URL carries an identifier or token never load the tag', () => {
  for (const path of [
    '/tickets/confirmation',
    '/tickets/recover',
    '/tickets/order',
    '/tickets/cancelled',
    '/national-show/vendors/register',
    '/national-show/vendors/payment',
    '/national-show/vendors/payment/status',
    '/national-show/vendors/photos',
    '/unsubscribe',
    '/newsletter/unsubscribe',
  ]) {
    assert.equal(shouldLoadAnalytics('nos.saoc.co.za', path), false, path);
  }
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/tickets'), true);
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/national-show/vendors/apply'), true);
});

test('the first page_view sends a location without query or hash', () => {
  assert.ok(gtagInlineScript().includes('page_location:location.origin+location.pathname'));
});

test('leaving the gate sets the opt-out flag and re-entering clears it', () => {
  const target: Record<string, unknown> = {};
  applyAnalyticsGate(target, true);
  assert.equal(target['ga-disable-G-HY8N215P91'], false);
  applyAnalyticsGate(target, false); // client navigation from / into /admin
  assert.equal(target['ga-disable-G-HY8N215P91'], true);
  applyAnalyticsGate(target, true);
  assert.equal(target['ga-disable-G-HY8N215P91'], false);
});

test('excluded routes are excluded in browser and internal form on both hosts', () => {
  const excluded = [
    '/vendors/register',
    '/vendors/payment',
    '/vendors/payment/status',
    '/vendors/photos',
    '/vsp',
    '/tickets/confirmation',
    '/tickets/recover',
    '/tickets/order',
    '/tickets/cancelled',
    '/unsubscribe',
    '/newsletter/unsubscribe',
    '/national-show/vendors/register',
    '/national-show/vendors/payment',
    '/national-show/vendors/payment/status',
    '/national-show/vendors/photos',
  ];
  for (const host of ['nos.saoc.co.za', 'saoc.co.za', 'www.saoc.co.za']) {
    for (const path of excluded) {
      assert.equal(shouldLoadAnalytics(host, path), false, `${host}${path}`);
    }
  }
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/vendors'), true);
  assert.equal(shouldLoadAnalytics('nos.saoc.co.za', '/vendors/apply'), true);
});

test('config turns the automatic page_view off and the first one is sent sanitised', () => {
  const script = gtagInlineScript();
  assert.ok(script.includes("gtag('config','G-HY8N215P91',{send_page_view:false});"));
  assert.ok(script.includes('page_location:location.origin+location.pathname'));
  assert.ok(!script.includes('location.href') && !script.includes('location.search'));
});

test('page_view is sent on each route change while allowed, never with a query string', () => {
  const sent: PageViewParams[] = [];
  const tracker = createPageViewTracker((params) => sent.push(params));
  const at = (pathname: string) => ({ origin: 'https://nos.saoc.co.za', pathname });
  tracker.route(true, at('/'), 'Home'); // first view is the inline script's
  assert.equal(sent.length, 0);
  tracker.route(true, at('/faq'), 'FAQ');
  assert.deepEqual(sent, [{ page_location: 'https://nos.saoc.co.za/faq', page_title: 'FAQ' }]);
  for (const view of sent) assert.ok(!/[?#]/.test(view.page_location));
});

test('no page_view for an excluded path, including on client navigation', () => {
  const sent: PageViewParams[] = [];
  const tracker = createPageViewTracker((params) => sent.push(params));
  const nos = (pathname: string) => ({ origin: 'https://nos.saoc.co.za', pathname });
  const allowedAt = (pathname: string) => shouldLoadAnalytics('nos.saoc.co.za', pathname);
  tracker.route(allowedAt('/'), nos('/'), 'Home');
  for (const path of ['/vendors/payment', '/tickets/recover', '/admin', '/vsp']) {
    tracker.route(allowedAt(path), nos(path), 'x'); // client navigation into an excluded page
  }
  assert.equal(sent.length, 0);
  tracker.route(allowedAt('/faq'), nos('/faq'), 'FAQ'); // and back out to a public page
  assert.equal(sent.length, 1);
  assert.equal(sent[0].page_location, 'https://nos.saoc.co.za/faq');
});
