// Drives the SearchOverlay combobox keyboard behaviour in jsdom (no browser).
// Run: pnpm exec tsx scripts/checks/search-overlay-keys.mts
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.self = dom.window; // next/link's idle-callback shim reads `self`
g.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
g.HTMLElement = dom.window.HTMLElement;
g.KeyboardEvent = dom.window.KeyboardEvent;
g.IS_REACT_ACT_ENVIRONMENT = true;
g.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve([]) });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { act } = React;
const { SearchOverlay } = await import('../../components/chrome/SearchOverlay');

const container = document.getElementById('root') as HTMLElement;
const root = createRoot(container);
let closed = 0;
await act(async () => {
  root.render(
    React.createElement(SearchOverlay, {
      open: true,
      onClose: () => {
        closed += 1;
      },
      showPastShows: false,
    }),
  );
});

const input = document.querySelector('input') as HTMLInputElement;
const options = () => Array.from(document.querySelectorAll('[role="option"]'));
const press = async (key: string) => {
  await act(async () => {
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true }));
  });
};

assert.equal(input.getAttribute('role'), 'combobox');
assert.equal(input.getAttribute('aria-expanded'), 'true');
const listbox = document.getElementById(input.getAttribute('aria-controls') ?? '');
assert.equal(listbox?.getAttribute('role'), 'listbox');
const count = options().length;
assert.ok(count > 1, 'suggestions render as options');
options().forEach((o) => assert.ok(o.id, 'option has id'));
assert.equal(input.getAttribute('aria-activedescendant'), null);

await press('ArrowDown');
assert.equal(input.getAttribute('aria-activedescendant'), options()[0].id);
assert.equal(options()[0].getAttribute('aria-selected'), 'true');
await press('ArrowDown');
assert.equal(input.getAttribute('aria-activedescendant'), options()[1].id);
await press('ArrowUp');
await press('ArrowUp');
assert.equal(input.getAttribute('aria-activedescendant'), options()[count - 1].id, 'wraps up');
await press('ArrowDown');
assert.equal(input.getAttribute('aria-activedescendant'), options()[0].id, 'wraps down');

await act(async () => {
  options()[2].dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true }));
});
assert.equal(options()[2].getAttribute('aria-selected'), 'true', 'mouse move activates the row');
await press('ArrowDown');
const selected = options().filter((o) => o.getAttribute('aria-selected') === 'true');
assert.equal(selected.length, 1, 'exactly one active row after mouse then key');
assert.equal(selected[0].id, options()[3].id);
await press('ArrowUp');
await press('ArrowUp');
await press('ArrowUp');
assert.equal(options()[0].getAttribute('aria-selected'), 'true');

let clicked = '';
options()[0].addEventListener('click', (e) => {
  e.preventDefault();
  clicked = options()[0].id;
});
await press('Enter');
assert.equal(clicked, options()[0].id, 'Enter activates the active option');
assert.ok(closed >= 1, 'activating an option closes the overlay');

await act(async () => {
  window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
});
assert.ok(closed >= 2, 'Escape still closes');

await act(async () => root.unmount());
process.stdout.write('search-overlay-keys: PASS\n');
process.exit(0);
