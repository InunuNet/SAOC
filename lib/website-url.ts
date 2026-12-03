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
// Whitespace or a control character anywhere in the text: new URL() would silently strip or encode it.
const UNSAFE_CHARACTERS = /[\s\x00-\x1f\x7f]/;

/**
 * The one website rule, shared by the vendor and sponsor paths. Returns the trimmed text with the
 * scheme applied, or null when it is refused. Accepted only when, after the https:// prepend, it
 * parses as an http or https URL with no embedded credentials and a host that contains a dot (so
 * "https://localhost" and "https://x" are refused). Whitespace and control characters anywhere
 * in the text are refused.
 */
export function parseWebUrl(value: string): string | null {
  const text = withHttpsScheme(value);
  if (UNSAFE_CHARACTERS.test(text)) return null;
  try {
    const url = new URL(text);
    const ok =
      WEB_PROTOCOLS.has(url.protocol) &&
      url.username === '' &&
      url.password === '' &&
      url.hostname.includes('.');
    return ok ? text : null;
  } catch {
    return null;
  }
}

/** True when `parseWebUrl` accepts the value. */
export function isWebUrl(value: string): boolean {
  return parseWebUrl(value) !== null;
}
