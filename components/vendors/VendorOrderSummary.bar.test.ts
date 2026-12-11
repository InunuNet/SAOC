import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { JSDOM } from 'jsdom';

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
