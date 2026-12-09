import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement } from 'react';

import { buildVendorOrderSummary } from '@/lib/vendor-order-summary';

// Designer check on PR 393: the sticky total bar must not cover the focused field (WCAG 2.4.11),
// the box controls must not shrink beside long labels, and the success h2 shows no focus ring.
// jsdom has no layout, so the geometry is covered by the class contract plus the close-on-leave
// behaviour that keeps the open panel from sitting over a field the vendor tabbed to.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = dom.window;
globals.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globals.IS_REACT_ACT_ENVIRONMENT = true;

const ROOT = path.resolve(__dirname, '../..');

function source(relative: string): string {
  return readFileSync(path.join(ROOT, relative), 'utf8');
}

test('the open total bar closes when focus leaves it and stays open for focus inside', async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorOrderSummaryBar } = await import('./VendorOrderSummary');
  const doc = dom.window.document;
  const container = doc.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  const summary = buildVendorOrderSummary(
    { boothSize: '', tableCount: '2', chairCount: '' },
    null,
  );
  await act(async () => {
    root.render(
      createElement('div', null, [
        createElement(VendorOrderSummaryBar, { key: 'bar', summary }),
        createElement('input', { key: 'field', id: 'outside-field' }),
      ]),
    );
  });
  const bar = doc.querySelector<HTMLDetailsElement>('[data-vendor-order-summary-bar]');
  const field = doc.getElementById('outside-field');
  const summaryEl = bar?.querySelector('summary');
  assert.ok(bar && field && summaryEl);

  const leave = (to: Element | null) =>
    summaryEl.dispatchEvent(
      new dom.window.FocusEvent('focusout', { bubbles: true, relatedTarget: to }),
    );

  await act(async () => {
    bar.open = true;
    leave(summaryEl);
  });
  assert.equal(bar.open, true, 'focus staying inside keeps the bar open');

  await act(async () => {
    leave(field);
  });
  assert.equal(bar.open, false, 'focus moving to a field closes the bar');

  const panel = bar.querySelector('div');
  assert.match(panel?.className ?? '', /max-h-\[40vh\]/);
  assert.ok(bar.querySelector('summary svg[aria-hidden="true"]'), 'chevron marks the bar as openable');

  await act(async () => {
    root.unmount();
  });
});

test('the form clears a focused control of the sticky bar', () => {
  assert.match(
    source('components/vendors/VendorRegisterForm.tsx'),
    /scroll-mb-\[86px\]/,
  );
});

test('the page reserves scroll padding while the bar is present and the form nudges focus', () => {
  assert.match(
    source('app/(nos)/national-show/nos-theme.css'),
    /html:has\(\[data-vendor-order-summary-bar\]\)\s*\{\s*scroll-padding-bottom: 86px;/,
  );
  assert.match(source('components/vendors/VendorRegisterForm.tsx'), /onFocus=\{handleFocusClearOfBar\}/);
  assert.match(source('components/vendors/VendorOrderSummary.tsx'), /motion-reduce:transition-none/);
  assert.match(source('components/vendors/VendorRegisterStepPanels.tsx'), /whitespace-nowrap after:/);
});

test('checkbox and radio controls never shrink beside long labels', () => {
  assert.match(source('components/vendors/VendorCheckboxField.tsx'), /checkboxNoShrinkClass\} mt-0\.5/);
  assert.match(source('components/vendors/VendorRadioGroupField.tsx'), /radioClass =\s*'size-6 shrink-0/);
});

test('the success heading takes programmatic focus without a ring', () => {
  assert.match(
    source('app/(nos)/national-show/nos-theme.css'),
    /\.nos-theme h2\[tabindex="-1"\]:focus[^{]*\{\s*outline: none;/,
  );
});

test('the terms link announces that it opens a new tab', () => {
  const panels = source('components/vendors/VendorRegisterStepPanels.tsx');
  // The cue lives in aria-label and a CSS glyph, so the contract's exact label text is untouched.
  assert.match(panels, /aria-label="Terms and Conditions \(opens in a new tab\)"/);
  assert.match(panels, /after:content-\['↗'\]/);
});
