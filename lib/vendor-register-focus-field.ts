const FOCUSABLE_SELECTOR = 'input, select, textarea, button, [tabindex]';
const FIELD_ID_PREFIX = 'vendor-register-';

/** The element id the form gives the control or group for a field key or table id. */
export function vendorRegisterFieldElementId(targetId: string): string {
  return `${FIELD_ID_PREFIX}${targetId}`;
}

/**
 * Scrolls the field for an error into view and moves focus to it: the control itself, or the
 * first control inside a group. Returns false when the form has no such element, so the caller
 * can let the link fall back to its plain anchor jump.
 */
export function focusVendorRegisterField(targetId: string, doc: Document = document): boolean {
  const element = doc.getElementById(vendorRegisterFieldElementId(targetId));
  if (element === null) return false;
  const focusable = element.matches(FOCUSABLE_SELECTOR)
    ? element
    : element.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
  const target = focusable ?? element;
  if (!target.hasAttribute('tabindex') && focusable === null) {
    target.setAttribute('tabindex', '-1');
  }
  target.scrollIntoView({ block: 'center' });
  target.focus({ preventScroll: true });
  return true;
}
