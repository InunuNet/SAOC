import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { DoorResultBanner } from '@/components/admin/DoorResultBanner';
import { bannerResultFor } from '@/components/admin/doorOfflineResult';
import type { OfflineScanResult } from '@/lib/door-offline/offline-scan';

function render(result: OfflineScanResult, typeTitles?: Record<string, string>): string {
  const banner = bannerResultFor({ via: 'offline', result });
  return renderToStaticMarkup(createElement(DoorResultBanner, { result: banner, typeTitles }));
}

const ADMITTED = {
  kind: 'admitted',
  firstAdmission: true,
  day: '2027-09-24',
  ticketType: 'day-pass',
} as unknown as OfflineScanResult; // test fixture: only the fields the mapper reads

test('A1: an offline admit headlines the catalogue title, not the slug', () => {
  const html = render(ADMITTED, { 'day-pass': 'Day Pass' });
  assert.match(html, />Day Pass</);
  assert.doesNotMatch(html, /day-pass/);
  assert.doesNotMatch(html, /2027-09-24/);
});

test('A1: a slug without a title falls back to the slug', () => {
  assert.match(render(ADMITTED, {}), />day-pass</);
});

test('A2: an offline admit uses the plain border, not the dashed test mark', () => {
  assert.doesNotMatch(render(ADMITTED, { 'day-pass': 'Day Pass' }), /border-dashed/);
});

test('A3: device problems get the warning card, an offline refusal keeps the error card', () => {
  const expired = render({ kind: 'refused', code: 'offline-expired' } as OfflineScanResult);
  const undecided = render({ kind: 'cannot-decide' } as unknown as OfflineScanResult);
  const failed = render({ kind: 'storage-failed' } as unknown as OfflineScanResult);
  for (const html of [expired, undecided, failed]) {
    assert.match(html, /bg-accent/);
    assert.match(html, /⚠/);
    assert.doesNotMatch(html, /bg-error|✕/);
  }
  assert.match(undecided, /Not checked in/);
  assert.match(undecided, /This phone can&#x27;t check tickets right now\. Use another phone\./);
  assert.doesNotMatch(undecided, /Network error/);
  const refused = render({ kind: 'refused', code: 'void' } as OfflineScanResult);
  assert.match(refused, /bg-error/);
  assert.doesNotMatch(refused, /border-dashed/);
});

test('F3: an offline admit of a door-test entry carries the test flag and the dashed border', () => {
  const testAdmit = { ...ADMITTED, test: true } as unknown as OfflineScanResult; // test fixture
  const html = render(testAdmit, { 'day-pass': 'Day Pass' });
  const banner = bannerResultFor({ via: 'offline', result: testAdmit });
  assert.ok(banner.success && banner.test === true);
  assert.match(html, /border-dashed/);
});
