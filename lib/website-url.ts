// A scheme is a letter followed by letters, digits, "+", "-" or "." and a colon. A colon followed
// by a digit is a port ("shop.co.za:8080"), not a scheme.
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:(?!\d)/i;

/**
 * Prepends `https://` to a website typed without a scheme ("www.shop.co.za"). A value that
 * already carries a scheme (http, https, javascript, mailto ...) is returned unchanged, so the
 * caller's own protocol check still refuses the unsafe ones. Blank input stays blank.
 */
export function withHttpsScheme(value: string): string {
  const text = value.trim();
  if (text === '' || text.startsWith('//') || SCHEME_PREFIX.test(text)) return text;
  return `https://${text}`;
}

const WEB_PROTOCOLS = new Set(['http:', 'https:']);

/** True when the value, after the https:// prepend rule, parses as an http or https URL. */
export function isWebUrl(value: string): boolean {
  try {
    return WEB_PROTOCOLS.has(new URL(withHttpsScheme(value)).protocol);
  } catch {
    return false;
  }
}
