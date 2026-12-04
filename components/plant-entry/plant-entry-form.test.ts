import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PLANT_ENTRY_LABELS, PLANT_ENTRY_TERMS, PLANT_ENTRY_TERMS_HEADING } from '../../lib/plant-entry-copy';
import {
  PLANT_ENTRY_ERROR_FIELDS,
  PLANT_ENTRY_ERROR_NETWORK,
  PLANT_ENTRY_ERROR_RATE_LIMITED,
  PLANT_ENTRY_ERROR_SUBMIT_FAILED,
  PLANT_ENTRY_ERROR_TOO_LARGE,
  PLANT_ENTRY_CLOSED_ERROR,
} from '../../lib/plant-entry-messages';
import { PlantEntryForm, PLANT_ENTRY_CLOSED_NOTICE } from './PlantEntryForm';
import { PlantEntrySuccess } from './PlantEntrySuccess';

// renderToStaticMarkup is the server snapshot: what the browser shows before React hydrates.
const ROOT = join(__dirname, '..', '..');
const GOLDEN = join(
  ROOT,
  '.agent/memory/project/specs/plant-entry-form/goldens/leeann-form-source.md',
);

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

// ---------------------------------------------------------------------------------------------
// R7: the terms, rendered, against her document character for character.

const TICK_INSTRUCTION = /\s*\((?:Accept by tick box|Yes\/No choice|as per above|tick box)\)\s*$/;
const BULLET = '• ';

/** Her terms from the golden: heading, then each term's visible lines in order, instructions removed. */
function goldenTermLines(): { heading: string; lines: string[] } {
  let text: string;
  try {
    text = readFileSync(GOLDEN, 'utf8');
  } catch {
    throw new Error(`golden not found at ${GOLDEN}: refresh the spec copy before running this test`);
  }
  const all = text.split('\n').map((line) => line.replace(/\r$/, ''));
  const start = all.findIndex((line) => line.startsWith('Terms and conditions of entry'));
  const end = all.findIndex((line) => line.startsWith('I declare that the information'));
  assert.ok(start >= 0 && end > start, 'golden terms block located');
  const lines: string[] = [];
  for (const raw of all.slice(start + 1, end)) {
    if (raw.trim() === '') continue;
    const numbered = /^(\d{1,2})\. (.*)$/.exec(raw);
    const visible = (numbered ? numbered[2] : raw).replace(TICK_INSTRUCTION, '');
    lines.push(visible.startsWith(BULLET) ? visible.slice(BULLET.length) : visible);
  }
  return { heading: all[start], lines };
}

/** The visible lines of the form's terms block, in order: each term's text, then its extras. */
function renderedTermLines(html: string): { heading: string; lines: string[] } {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
  const list = dom.window.document.querySelector('ol.list-decimal');
  assert.ok(list, 'terms list rendered');
  const heading = list.previousElementSibling?.textContent ?? '';
  const lines: string[] = [];
  for (const term of Array.from(list.children)) {
    for (const part of Array.from(term.children)) {
      if (part.tagName === 'UL') {
        for (const bullet of Array.from(part.children)) lines.push(bullet.textContent ?? '');
      } else {
        lines.push((part.querySelector('label') ?? part).textContent?.replace(/\s*\*$/, '') ?? '');
      }
    }
  }
  dom.window.close();
  return { heading, lines };
}

test('R7: the form renders her terms heading and every term, term 10 in full, as her document has them', () => {
  const golden = goldenTermLines();
  const rendered = renderedTermLines(renderToStaticMarkup(createElement(PlantEntryForm, { closed: false })));
  assert.equal(rendered.heading, golden.heading);
  assert.deepEqual(rendered.lines, golden.lines);
  assert.equal(golden.lines.length, 9 + 1 + 3 + 6 + 3, 'terms 1-9, then term 10 with all its lines');
});

test('R7: the Plant Entry page section renders the same four term fields the form does, so term 10 cannot be dropped', () => {
  const source = readFileSync(join(ROOT, 'app/(nos)/national-show/plant-entry/page.tsx'), 'utf8');
  const section = source.slice(source.indexOf('data-plant-entry-section'));
  for (const field of ['term.text', 'term.paragraphs', 'term.bullets', 'term.closing']) {
    assert.ok(section.includes(field), `page section renders ${field}`);
  }
});

// ---------------------------------------------------------------------------------------------
// A real DOM render of the form, with a fake fetch. No network, no browser.

const DOM_GLOBALS = [
  'window',
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLFieldSetElement',
  'Node',
  'Event',
  'requestAnimationFrame',
] as const;
const SOCIETY = 'Walker Bay Orchid Society';
const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HTTP_CREATED = 201;

interface FetchCall {
  url: string;
  raw: string;
  body: Record<string, unknown>;
}

type FetchImpl = (call: FetchCall) => Promise<Response>;

interface Screen {
  dom: JSDOM;
  container: HTMLElement;
  calls: FetchCall[];
  setText(id: string, value: string): Promise<void>;
  click(target: Element | string): Promise<void>;
  submit(): Promise<void>;
  fillRow(index: number, plantName: string): Promise<void>;
  fillAll(): Promise<void>;
  alerts(): string;
  text(): string;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

async function withScreen(
  fetchImpl: FetchImpl,
  run: (screen: Screen) => Promise<void>,
  closed = false,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  // jsdom does not lay anything out, so it has no scrollIntoView; the combobox calls it.
  dom.window.Element.prototype.scrollIntoView = () => undefined;
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, {
      value: domWindow[key] ?? ((cb: () => void) => setTimeout(cb, 0)),
      configurable: true,
      writable: true,
    });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = async (input, init) => {
    const raw = String(init?.body);
    const call = { url: String(input), raw, body: JSON.parse(raw) as Record<string, unknown> };
    calls.push(call);
    return fetchImpl(call);
  };

  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  const byId = (id: string) => {
    const element = container.querySelector<HTMLInputElement>(`#${id}`);
    assert.ok(element, `no element #${id}`);
    return element;
  };
  const click = (target: Element | string) =>
    act(async () => {
      const element =
        typeof target === 'string'
          ? Array.from(container.querySelectorAll('button')).find((b) => b.textContent === target)
          : target;
      assert.ok(element, `nothing to click: ${String(target)}`);
      element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  const setText = (id: string, value: string) =>
    act(async () => {
      const input = byId(id);
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
      assert.ok(setter);
      setter.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  const fillRow = async (index: number, plantName: string) => {
    await setText(`vendor-register-plants-${index}-plantName`, plantName);
    await setText(`vendor-register-plants-${index}-classNumber`, '12');
    await click(byId(`vendor-register-plants-${index}-nationalShowJudging-true`));
    await click(byId(`vendor-register-plants-${index}-saocJudging-false`));
  };
  const screen: Screen = {
    dom,
    container,
    calls,
    setText,
    click,
    fillRow,
    submit: () =>
      act(async () => {
        const form = container.querySelector('form');
        assert.ok(form);
        form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      }),
    fillAll: async () => {
      await setText('vendor-register-name', 'Lena');
      await setText('vendor-register-surname', 'Moreau');
      await setText('vendor-register-societyName', SOCIETY);
      await act(async () => {
        byId('vendor-register-societyName').dispatchEvent(
          new dom.window.Event('focusout', { bubbles: true }),
        );
      });
      await setText('vendor-register-contactCell', '+27821234567');
      await setText('vendor-register-email', 'lena.test@example.invalid');
      await fillRow(0, 'Test Cattleya');
      for (const key of ['diseaseRemoval', 'lateEntries', 'collection', 'declaration']) {
        await click(byId(`vendor-register-${key}`));
      }
    },
    alerts: () =>
      Array.from(container.querySelectorAll('[role="alert"]'))
        .map((node) => node.textContent ?? '')
        .join(' | '),
    text: () => container.textContent ?? '',
  };

  try {
    await act(async () => {
      root.render(createElement(PlantEntryForm, { closed }));
    });
    await run(screen);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
}

const NEVER_CALLED: FetchImpl = async () => {
  throw new Error('the form must not reach the server');
};

test('add and remove lines, and an empty submit puts each error on its field and in the summary', async () => {
  await withScreen(NEVER_CALLED, async (screen) => {
    const groups = () => screen.container.querySelectorAll('[role="group"]').length;
    const startGroups = groups();
    await screen.click('Add plant row');
    assert.equal(groups(), startGroups + 1);
    await screen.click('Remove row');
    assert.equal(groups(), startGroups);

    await screen.submit();
    assert.equal(screen.calls.length, 0, 'an invalid form never reaches the server');
    const summary = screen.container.querySelector('[role="alert"] ul');
    assert.ok(summary, 'error summary shown');
    assert.ok(summary.querySelectorAll('li').length >= 5);
    assert.ok(screen.container.querySelectorAll('[aria-invalid="true"]').length >= 5);
    assert.equal(screen.container.querySelectorAll('[data-plant-id]').length, 0);
    assert.equal(screen.container.querySelectorAll('[data-grower-code]').length, 0);
  });
});

test('a valid submit shows the code and ids the server issued, in order', async () => {
  await withScreen(
    async () => jsonResponse(HTTP_CREATED, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1'] }),
    async (screen) => {
      await screen.fillAll();
      await screen.submit();
      assert.equal(screen.calls.length, 1);
      assert.equal(screen.container.querySelector('[data-grower-code]')?.textContent, 'LM1-SS');
      const ids = Array.from(screen.container.querySelectorAll('[data-plant-id]')).map((n) => n.textContent);
      assert.equal(ids.length, 1);
      assert.ok(ids[0]?.startsWith('LM1-SS-1'));
      assert.equal(screen.container.querySelector('form'), null);
    },
  );
});

// R1 ------------------------------------------------------------------------------------------

test('R1: what the form posts always carries _hp and a v4 submission token', async () => {
  await withScreen(
    async () => jsonResponse(HTTP_CREATED, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1'] }),
    async (screen) => {
      await screen.fillAll();
      await screen.submit();
      const [call] = screen.calls;
      assert.equal(call.url, '/api/plant-entries');
      assert.equal(Object.hasOwn(call.body, '_hp'), true);
      assert.equal(call.body._hp, '');
      assert.match(String(call.body.submissionToken), TOKEN_PATTERN);
    },
  );
});

test('R1: a bot that fills the honeypot is stopped at the form and nothing is posted', async () => {
  await withScreen(NEVER_CALLED, async (screen) => {
    await screen.fillAll();
    const honeypot = screen.container.querySelector<HTMLInputElement>('input[name="_hp"]');
    assert.ok(honeypot);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(screen.dom.window.HTMLInputElement.prototype, 'value')?.set;
      assert.ok(setter);
      setter.call(honeypot, 'http://spam.example');
      honeypot.dispatchEvent(new screen.dom.window.Event('input', { bubbles: true }));
    });
    await screen.submit();
    assert.equal(screen.calls.length, 0);
    assert.match(screen.alerts(), /Something went wrong\. Please try again\./);
  });
});

// R2 ------------------------------------------------------------------------------------------

test('R2: remove a row after a failed submit and the surviving blank row is marked, described and listed', async () => {
  await withScreen(NEVER_CALLED, async (screen) => {
    await screen.click('Add plant row');
    await screen.click('Add plant row');
    await screen.fillRow(0, 'First');
    await screen.fillRow(1, 'Second');
    // Row 3 is left blank. Submit, then remove row 2 (the filled one above the blank row).
    await screen.submit();
    const removeButtons = () =>
      Array.from(screen.container.querySelectorAll('button')).filter((b) => b.textContent === 'Remove row');
    assert.equal(removeButtons().length, 3);
    await screen.click(removeButtons()[1]);

    const field = (id: string) => screen.container.querySelector<HTMLInputElement>(`#vendor-register-${id}`);
    // The blank row is now row 2.
    for (const key of ['plantName', 'classNumber']) {
      const input = field(`plants-1-${key}`);
      assert.ok(input, key);
      assert.equal(input.getAttribute('aria-invalid'), 'true', `${key} marked`);
      const describedBy = input.getAttribute('aria-describedby');
      assert.ok(describedBy, `${key} described`);
      assert.match(screen.container.querySelector(`#${describedBy}`)?.textContent ?? '', /is required\./);
    }
    for (const key of ['nationalShowJudging', 'saocJudging']) {
      assert.equal(field(`plants-1-${key}`)?.getAttribute('aria-invalid'), 'true', `${key} marked`);
    }
    // Row 1 is complete and carries no mark.
    assert.equal(field('plants-0-plantName')?.getAttribute('aria-invalid'), null);
    // The summary lists the blank row's fields, as its row 2, and nothing for a third row.
    const links = Array.from(screen.container.querySelectorAll('[role="alert"] a')).map((a) => ({
      href: a.getAttribute('href'),
      text: a.textContent,
    }));
    const plantLinks = links.filter((link) => link.href?.includes('plants-'));
    assert.deepEqual(
      plantLinks.map((link) => link.href),
      [
        '#vendor-register-plants-1-plantName',
        '#vendor-register-plants-1-classNumber',
        '#vendor-register-plants-1-nationalShowJudging',
        '#vendor-register-plants-1-saocJudging',
      ],
    );
    assert.match(plantLinks[0].text ?? '', new RegExp(`${PLANT_ENTRY_LABELS.plantName} 2 is required\\.`));
    assert.equal(field('plants-2-plantName'), null);
  });
});

test('R2: fixing the field clears its mark at once, with no stored error left behind', async () => {
  await withScreen(NEVER_CALLED, async (screen) => {
    await screen.submit();
    const name = () => screen.container.querySelector('#vendor-register-name');
    assert.equal(name()?.getAttribute('aria-invalid'), 'true');
    await screen.setText('vendor-register-name', 'Lena');
    assert.equal(name()?.getAttribute('aria-invalid'), null);
  });
});

// R3 ------------------------------------------------------------------------------------------

const REFUSALS: Array<[label: string, respond: FetchImpl, expected: string]> = [
  ['413', async () => jsonResponse(413, { error: 'Request body too large.' }), PLANT_ENTRY_ERROR_TOO_LARGE],
  ['429', async () => jsonResponse(429, { error: 'x' }), PLANT_ENTRY_ERROR_RATE_LIMITED],
  ['500', async () => jsonResponse(500, { error: 'x' }), PLANT_ENTRY_ERROR_SUBMIT_FAILED],
  ['502 html from a proxy', async () => new Response('<html>Bad gateway</html>', { status: 502 }), PLANT_ENTRY_ERROR_SUBMIT_FAILED],
  ['403 that is not the closed code', async () => jsonResponse(403, { error: 'forbidden' }), PLANT_ENTRY_ERROR_SUBMIT_FAILED],
  ['network failure', async () => { throw new TypeError('Failed to fetch'); }, PLANT_ENTRY_ERROR_NETWORK],
  ['400 the form could not see', async () => jsonResponse(400, { error: 'x', fieldErrors: ['societyName is invalid'] }), PLANT_ENTRY_ERROR_FIELDS],
];

test('R3: every refusal that is not a field error shows a visible message in the error region', async () => {
  for (const [label, respond, expected] of REFUSALS) {
    await withScreen(respond, async (screen) => {
      await screen.fillAll();
      await screen.submit();
      assert.equal(screen.calls.length, 1, label);
      assert.equal(screen.alerts(), expected, label);
      assert.ok(screen.container.querySelector('form'), `${label}: the form stays so the grower can retry`);
      assert.equal(screen.container.querySelector('button[type="submit"]')?.hasAttribute('disabled'), false, label);
    });
  }
});

test('R3: the closing refusal shows the closed notice and removes the form', async () => {
  await withScreen(async () => jsonResponse(403, { error: PLANT_ENTRY_CLOSED_ERROR }), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    assert.ok(screen.text().includes(PLANT_ENTRY_CLOSED_NOTICE));
    assert.equal(screen.container.querySelector('form'), null);
  });
});

// R4 ------------------------------------------------------------------------------------------

test('R4: a double submit in one tick posts once', async () => {
  let release: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  await withScreen(async () => pending, async (screen) => {
    await screen.fillAll();
    await act(async () => {
      const form = screen.container.querySelector('form');
      assert.ok(form);
      // Two submit events before React can re-render: only the synchronous guard can stop the second.
      form.dispatchEvent(new screen.dom.window.Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new screen.dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(screen.calls.length, 1);
    await act(async () => {
      release(jsonResponse(HTTP_CREATED, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1'] }));
    });
    assert.equal(screen.calls.length, 1);
  });
});

test('R4: a retry in the same form session reuses the token, a new form gets a new one', async () => {
  let first = '';
  await withScreen(async () => jsonResponse(500, { error: 'x' }), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    await screen.submit();
    assert.equal(screen.calls.length, 2);
    first = String(screen.calls[0].body.submissionToken);
    assert.match(first, TOKEN_PATTERN);
    assert.equal(screen.calls[1].body.submissionToken, first);
  });
  await withScreen(async () => jsonResponse(500, { error: 'x' }), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    assert.notEqual(screen.calls[0].body.submissionToken, first);
  });
});

test('R4: the token is made once, even when the page is not a secure context', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID');
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
  try {
    await withScreen(async () => jsonResponse(500, { error: 'x' }), async (screen) => {
      await screen.fillAll();
      await screen.submit();
      assert.match(String(screen.calls[0].body.submissionToken), TOKEN_PATTERN);
    });
  } finally {
    if (original) Object.defineProperty(globalThis.crypto, 'randomUUID', original);
    else Reflect.deleteProperty(globalThis.crypto, 'randomUUID');
  }
});

// R6 ------------------------------------------------------------------------------------------

test('R6: nothing the grower sees or hears calls a plant entry an application', async () => {
  const strings = [
    PLANT_ENTRY_ERROR_TOO_LARGE,
    PLANT_ENTRY_ERROR_RATE_LIMITED,
    PLANT_ENTRY_ERROR_SUBMIT_FAILED,
    PLANT_ENTRY_ERROR_NETWORK,
    PLANT_ENTRY_ERROR_FIELDS,
    PLANT_ENTRY_CLOSED_NOTICE,
    renderToStaticMarkup(createElement(PlantEntryForm, { closed: false })),
  ];
  await withScreen(NEVER_CALLED, async (screen) => {
    await screen.submit();
    strings.push(screen.container.innerHTML);
  });
  for (const text of strings) assert.doesNotMatch(text, /\bapplications?\b/i);
});

// R3 round: a token is bound to one content ----------------------------------------------------

/** Every control the grower can edit or press to change what the next send would carry. */
function editableControls(container: HTMLElement): HTMLInputElement[] {
  const controls = Array.from(
    container.querySelectorAll<HTMLInputElement>('input:not([name="_hp"]):not([type="hidden"])'),
  );
  assert.ok(controls.length > 10, 'the form has its fields');
  return controls;
}

function rowButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button')).filter(
    (b) => b.textContent === 'Add plant row' || b.textContent === 'Remove row',
  );
}

test('T1: after a lost response every field and row control is locked, and the retry is byte-identical', async () => {
  let attempt = 0;
  await withScreen(
    async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('Failed to fetch');
      return jsonResponse(HTTP_CREATED, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1'] });
    },
    async (screen) => {
      await screen.fillAll();
      await screen.click('Add plant row');
      await screen.fillRow(1, 'Second plant');
      await screen.submit();
      assert.equal(screen.alerts(), PLANT_ENTRY_ERROR_NETWORK);
      for (const control of editableControls(screen.container)) {
        assert.equal(control.disabled, true, `${control.id} must be locked`);
      }
      const buttons = rowButtons(screen.container);
      assert.ok(buttons.length >= 3);
      for (const button of buttons) assert.equal(button.disabled, true, `${button.textContent} must be locked`);
      assert.equal(screen.container.querySelector('button[type="submit"]')?.hasAttribute('disabled'), false);

      await screen.submit();
      assert.equal(screen.calls.length, 2);
      assert.equal(screen.calls[1].raw, screen.calls[0].raw, 'the retry must be the same bytes');
      assert.ok(screen.container.querySelector('[data-grower-code]'));
    },
  );
});

test('T1: a server error that is not a definitive answer keeps the form locked', async () => {
  for (const status of [500, 502, 503]) {
    await withScreen(async () => jsonResponse(status, { error: 'x' }), async (screen) => {
      await screen.fillAll();
      await screen.submit();
      for (const control of editableControls(screen.container)) assert.equal(control.disabled, true, String(status));
    });
  }
});

test('T1: a definitive refusal (400, 413, 429) unlocks the form so the grower can correct it', async () => {
  for (const status of [400, 413, 429]) {
    await withScreen(async () => jsonResponse(status, { error: 'x' }), async (screen) => {
      await screen.fillAll();
      await screen.submit();
      for (const control of editableControls(screen.container)) assert.equal(control.disabled, false, String(status));
      for (const button of rowButtons(screen.container)) assert.equal(button.disabled, false, String(status));
    });
  }
});

test('T1: after a 400 an edited form is a new body (the lock does not pin the old content)', async () => {
  await withScreen(async () => jsonResponse(400, { error: 'x' }), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    await screen.setText('vendor-register-plants-0-plantName', 'Corrected');
    await screen.submit();
    assert.equal(screen.calls.length, 2);
    assert.notEqual(screen.calls[1].raw, screen.calls[0].raw);
    assert.equal(JSON.stringify(screen.calls[1].body).includes('Corrected'), true);
  });
});

test('T4: the success view never shows a blank ID, whatever the response and the sent rows', async () => {
  await withScreen(
    async () => jsonResponse(HTTP_CREATED, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1', ''] }),
    async (screen) => {
      await screen.fillAll();
      await screen.submit();
      const ids = Array.from(screen.container.querySelectorAll('[data-plant-id]')).map((n) => n.textContent ?? '');
      assert.equal(ids.length, 1);
      assert.ok(ids.every((id) => id.trim() !== ''));
    },
  );
  const html = renderToStaticMarkup(
    createElement(PlantEntrySuccess, {
      issued: { growerCode: 'G', plants: [{ plantName: 'Only', plantId: '' }, { plantName: '', plantId: 'P-2' }] },
    }),
  );
  assert.deepEqual([...html.matchAll(/data-plant-id="">([^<]*)</g)].map((m) => m[1]), ['P-2']);
});

test('T4: when the response has more IDs than rows were sent, code and IDs show with no invented names', async () => {
  await withScreen(
    async () =>
      jsonResponse(HTTP_CREATED, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1', 'LM1-SS-2'] }),
    async (screen) => {
      await screen.fillAll();
      await screen.submit();
      assert.equal(screen.container.querySelector('[data-grower-code]')?.textContent, 'LM1-SS');
      const ids = Array.from(screen.container.querySelectorAll('[data-plant-id]')).map((n) => n.textContent ?? '');
      assert.equal(ids.length, 2);
      assert.equal(screen.text().includes('Test Cattleya'), false, 'a name is shown only when the counts match');
    },
  );
});

// T1b: once an attempt was indeterminate, only 201 and the closed refusal end the lock ---------

function respondInOrder(answers: Array<() => Promise<Response>>): FetchImpl {
  let index = 0;
  return async () => answers[Math.min(index++, answers.length - 1)]();
}
const LOST = async (): Promise<Response> => { throw new TypeError('Failed to fetch'); };
const STORED = async () =>
  jsonResponse(HTTP_CREATED, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1'] });

function assertLocked(screen: Screen, locked: boolean, label: string) {
  for (const control of editableControls(screen.container)) {
    assert.equal(control.disabled, locked, `${label}: ${control.id}`);
  }
  for (const button of rowButtons(screen.container)) assert.equal(button.disabled, locked, label);
}

test('T1b: a lost response, then a 429: still locked, the 429 message shows, the third send is identical and shows the stored code', async () => {
  const limited = async () => jsonResponse(429, { error: 'x' });
  await withScreen(respondInOrder([LOST, limited, STORED]), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    await screen.submit();
    assert.equal(screen.alerts(), PLANT_ENTRY_ERROR_RATE_LIMITED);
    assertLocked(screen, true, '429 after a lost response');
    await screen.submit();
    assert.equal(screen.calls.length, 3);
    assert.equal(screen.calls[1].raw, screen.calls[0].raw);
    assert.equal(screen.calls[2].raw, screen.calls[0].raw);
    assert.equal(screen.container.querySelector('[data-grower-code]')?.textContent, 'LM1-SS');
  });
});

test('T1b: a lost response, then a 400 or a 413, keeps the form locked with that message', async () => {
  const cases: Array<[number, string]> = [[400, PLANT_ENTRY_ERROR_SUBMIT_FAILED], [413, PLANT_ENTRY_ERROR_TOO_LARGE]];
  for (const [status, message] of cases) {
    const refusal = async () => jsonResponse(status, { error: 'x' });
    await withScreen(respondInOrder([LOST, refusal, STORED]), async (screen) => {
      await screen.fillAll();
      await screen.submit();
      await screen.submit();
      assertLocked(screen, true, String(status));
      assert.equal(screen.alerts(), message, String(status));
      await screen.submit();
      assert.equal(screen.calls[2].raw, screen.calls[0].raw);
      assert.ok(screen.container.querySelector('[data-grower-code]'));
    });
  }
});

test('T1b: a 5xx also sets the flag, and an unreadable answer does too', async () => {
  const limited = async () => jsonResponse(429, { error: 'x' });
  for (const first of [async () => jsonResponse(502, { error: 'x' }), async () => new Response('<html>', { status: 200 })]) {
    await withScreen(respondInOrder([first, limited]), async (screen) => {
      await screen.fillAll();
      await screen.submit();
      await screen.submit();
      assertLocked(screen, true, 'after an indeterminate first answer');
    });
  }
});

test('T1b: with no indeterminate attempt, a first-attempt 429 still unlocks', async () => {
  await withScreen(respondInOrder([async () => jsonResponse(429, { error: 'x' })]), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    assertLocked(screen, false, 'first-attempt 429');
    assert.equal(screen.alerts(), PLANT_ENTRY_ERROR_RATE_LIMITED);
  });
});

test('T1b: the flag is never cleared; a later 429 after a definitive-looking history stays locked', async () => {
  const limited = async () => jsonResponse(429, { error: 'x' });
  await withScreen(respondInOrder([LOST, limited, limited]), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    await screen.submit();
    await screen.submit();
    assertLocked(screen, true, 'second 429');
  });
});

test('T1b: after a lost response, the closed refusal shows the closed state', async () => {
  await withScreen(
    respondInOrder([LOST, async () => jsonResponse(403, { error: PLANT_ENTRY_CLOSED_ERROR })]),
    async (screen) => {
      await screen.fillAll();
      await screen.submit();
      await screen.submit();
      assert.ok(screen.text().includes(PLANT_ENTRY_CLOSED_NOTICE));
      assert.equal(screen.container.querySelector('form'), null);
    },
  );
});

test('R5: a 200 with a success body after a lost response is not a success: locked, failure message, no code', async () => {
  const okButNot201 = async () =>
    jsonResponse(200, { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1'] });
  await withScreen(respondInOrder([LOST, okButNot201]), async (screen) => {
    await screen.fillAll();
    await screen.submit();
    await screen.submit();
    assertLocked(screen, true, '200 with a success body');
    assert.equal(screen.alerts(), PLANT_ENTRY_ERROR_SUBMIT_FAILED);
    assert.equal(screen.container.querySelector('[data-grower-code]'), null);
  });
});

test('R5: a 201 with a malformed body stays locked and shows no code', async () => {
  const malformed: unknown[] = [
    { success: true, plantIds: ['LM1-SS-1'] },
    { success: true, growerCode: 'LM1-SS', plantIds: [] },
    { success: true, growerCode: 'LM1-SS', plantIds: [1] },
  ];
  for (const body of malformed) {
    await withScreen(respondInOrder([async () => jsonResponse(HTTP_CREATED, body)]), async (screen) => {
      await screen.fillAll();
      await screen.submit();
      assertLocked(screen, true, JSON.stringify(body));
      assert.equal(screen.alerts(), PLANT_ENTRY_ERROR_SUBMIT_FAILED);
      assert.equal(screen.container.querySelector('[data-grower-code]'), null);
    });
  }
});

test('R5: the form decides nothing itself: no .ok and no numeric status comparison in PlantEntryForm.tsx', () => {
  const source = readFileSync(join(ROOT, 'components', 'plant-entry', 'PlantEntryForm.tsx'), 'utf8');
  assert.equal(/\.ok\b/.test(source), false, 'response.ok');
  assert.equal(/status\s*[!=]==?\s*\d|\d\s*[!=]==?\s*\w*status/i.test(source), false, 'numeric status compare');
});
