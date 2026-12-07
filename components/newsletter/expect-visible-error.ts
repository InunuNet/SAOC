import assert from 'node:assert/strict';

// Shared by every newsletter error test: "visible" is a real assertion, not text presence. A message
// rendered as `<p role="alert" class="sr-only">` (the old invisible behaviour) fails it.

const HIDING_CLASSES = ['sr-only', 'hidden'];

function assertNotHidden(el: Element, label: string): void {
  const tokens = (el.getAttribute('class') ?? '').split(/\s+/);
  for (const hiding of HIDING_CLASSES) {
    assert.equal(tokens.includes(hiding), false, `${label} <${el.tagName.toLowerCase()}> carries class ${hiding}`);
  }
  assert.equal(el.hasAttribute('hidden'), false, `${label} carries the hidden attribute`);
  assert.notEqual(el.getAttribute('aria-hidden'), 'true', `${label} is aria-hidden`);
  const style = (el.getAttribute('style') ?? '').replace(/\s+/g, '').toLowerCase();
  assert.equal(style.includes('display:none'), false, `${label} has display:none`);
  assert.equal(style.includes('visibility:hidden'), false, `${label} has visibility:hidden`);
}

/**
 * The element holding the message reads exactly `text`, is rendered through the expected error class,
 * and neither it nor any ancestor up to and including the form hides it.
 */
export function expectVisibleError(node: Element | null | undefined, text: string, form: Element, errorClass: string): void {
  assert.ok(node, `no element holds "${text}"`);
  assert.equal((node.textContent ?? '').trim(), text);
  assert.ok(
    (node.getAttribute('class') ?? '').includes(errorClass),
    `message element does not use the error class "${errorClass}"`,
  );
  for (let el: Element | null = node; el !== null; el = el.parentElement) {
    assertNotHidden(el, `"${text}"`);
    if (el === form) return;
  }
  assert.fail('message element is not inside the form');
}

/** `aria-describedby` on the field names an element in the form whose text is exactly `text`. */
export function expectDescribedBy(field: Element, text: string, form: Element): Element {
  const ids = (field.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
  assert.ok(ids.length > 0, 'field has no aria-describedby');
  const target = ids
    .map((id) => form.querySelector(`[id="${id}"]`))
    .find((el): el is Element => el !== null && (el.textContent ?? '').trim() === text);
  assert.ok(target, `no aria-describedby target reads exactly "${text}"`);
  return target;
}
