import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PLANT_ENTRY_LABELS, PLANT_ENTRY_TERMS, PLANT_ENTRY_TERMS_HEADING } from '../../lib/plant-entry-copy';
import { PlantEntryForm, PLANT_ENTRY_CLOSED_NOTICE } from './PlantEntryForm';
import { PlantEntrySuccess } from './PlantEntrySuccess';

// renderToStaticMarkup is the server snapshot: what the browser shows before React hydrates.
const ROOT = join(__dirname, '..', '..');

function tagContaining(html: string, needle: string): string {
  const tags = html.match(/<(?:button|input|form)\b[^>]*>/g) ?? [];
  const found = tags.find((tag) => tag.includes(needle));
  assert.ok(found, `no tag containing ${needle}`);
  return found;
}

test('before hydration the submit button is disabled and no ID is shown', () => {
  const html = renderToStaticMarkup(createElement(PlantEntryForm, { closed: false }));
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
  assert.doesNotMatch(html, /data-plant-id|data-grower-code/);
  assert.doesNotMatch(html, new RegExp(PLANT_ENTRY_LABELS.growerCode));
});

test('the live region is in the server markup, with the honeypot hidden and unreachable', () => {
  const html = renderToStaticMarkup(createElement(PlantEntryForm, { closed: false }));
  assert.match(html, /role="status"[^>]*aria-live="polite"|aria-live="polite"[^>]*role="status"/);
  assert.match(tagContaining(html, 'name="_hp"'), /tabindex="-1"/);
  assert.match(html, /class="hidden" aria-hidden="true"/);
});

test('the form renders every term from the copy module and her heading', () => {
  const html = renderToStaticMarkup(createElement(PlantEntryForm, { closed: false }));
  assert.ok(html.includes(PLANT_ENTRY_TERMS_HEADING.replace(/&/g, '&amp;')));
  assert.equal(PLANT_ENTRY_TERMS.length, 10);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 4, 'terms 4, 5, 8 and the declaration');
});

test('closed: the notice shows in the live region and there is no form to submit', () => {
  const html = renderToStaticMarkup(createElement(PlantEntryForm, { closed: true }));
  assert.ok(html.includes(PLANT_ENTRY_CLOSED_NOTICE));
  assert.doesNotMatch(html, /<form\b/);
});

test('the success view shows the grower code and each ID the server issued, in order', () => {
  const html = renderToStaticMarkup(
    createElement(PlantEntrySuccess, {
      issued: {
        growerCode: 'G-TEST',
        plants: [
          { plantName: 'First', plantId: 'P-1' },
          { plantName: 'Second', plantId: 'P-2' },
        ],
      },
    }),
  );
  assert.match(html, /data-grower-code="">G-TEST</);
  const ids = [...html.matchAll(/data-plant-id="">(P-\d)/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['P-1', 'P-2']);
  assert.ok(html.includes(PLANT_ENTRY_TERMS[0].text.replace(/&/g, '&amp;')));
});

test('the Plant Entry page and the form both take their wording from the copy module', () => {
  const page = readFileSync(join(ROOT, 'app/(nos)/national-show/plant-entry/page.tsx'), 'utf8');
  assert.match(page, /from '@\/lib\/plant-entry-copy'/);
  const terms = readFileSync(join(ROOT, 'components/plant-entry/PlantEntryTerms.tsx'), 'utf8');
  assert.match(terms, /from '@\/lib\/plant-entry-copy'/);
  const form = readFileSync(join(ROOT, 'app/(nos)/national-show/plant-entry/form/page.tsx'), 'utf8');
  assert.match(form, /Plant entry form/);
  assert.match(form, /closed=\{!isPlantEntryOpen\(new Date\(\)\)\}/);
});

const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'requestAnimationFrame'] as const;

test('add and remove lines, and an empty submit puts each error on its field and in the summary', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key] ?? ((cb: () => void) => setTimeout(cb, 0)), configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 500 });
  };

  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  const groups = () => container.querySelectorAll('[role="group"]').length;
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label);
      assert.ok(button, `no button ${label}`);
      button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    });

  try {
    await act(async () => {
      root.render(createElement(PlantEntryForm, { closed: false }));
    });
    const startGroups = groups();
    await click('Add plant row');
    assert.equal(groups(), startGroups + 1);
    await click('Remove row');
    assert.equal(groups(), startGroups);

    await act(async () => {
      const form = container.querySelector('form');
      assert.ok(form);
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(fetchCalls, 0, 'an invalid form never reaches the server');
    const summary = container.querySelector('[role="alert"] ul');
    assert.ok(summary, 'error summary shown');
    assert.ok(summary.querySelectorAll('li').length >= 5);
    const invalid = container.querySelectorAll('[aria-invalid="true"]');
    assert.ok(invalid.length >= 5, 'fields carry aria-invalid');
    assert.doesNotMatch(container.textContent ?? '', /data-plant-id/);
    assert.equal(container.querySelectorAll('[data-plant-id]').length, 0);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});
