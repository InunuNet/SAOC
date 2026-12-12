/**
 * Sanitiser for visitor-typed text that an acknowledgement email echoes back (security M1).
 *
 * The contact acknowledgement repeats the visitor's name and subject in a genuine SAOC-signed
 * email sent to an address the visitor chose, so a link or phone number typed into those fields
 * would be delivered, clickable, under SAOC's sending domain. This removes links and email
 * addresses, collapses whitespace and caps the length. A real name or subject with no link comes
 * out unchanged. React already escapes markup, so angle brackets are left alone.
 */

export const ECHO_NAME_MAX_LENGTH = 80;
export const ECHO_SUBJECT_MAX_LENGTH = 120;

const ELLIPSIS = '…';

/** Zero-width and bidi-control characters, removed so they cannot hide a link from the checks. */
const INVISIBLE_CHARS = /[​-‏‪-‮⁠﻿]/g;

/** Generic TLDs a bare `name.tld` token is treated as a domain for (two-letter ones always are). */
const COMMON_TLDS =
  'com|net|org|info|biz|xyz|top|click|link|online|site|shop|store|app|dev|edu|gov|club|live|work|' +
  'vip|icu|buzz|cc|tk';

const EMAIL_ADDRESS = /\S+@\S+/g;
const SCHEME_URL = /\b[a-z][a-z0-9+.-]*:\/\/\S*/gi;
const WWW_URL = /\bwww\.\S*/gi;
const DOMAIN_WITH_PATH = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*/gi;
const BARE_DOMAIN = new RegExp(
  `\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${COMMON_TLDS}|[a-z]{2})\\b`,
  'gi',
);

function truncate(value: string, maxLength: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxLength) return value;
  return `${chars.slice(0, maxLength - 1).join('').trimEnd()}${ELLIPSIS}`;
}

function sanitiseEchoedText(raw: string, maxLength: number): string {
  const stripped = raw
    .replace(INVISIBLE_CHARS, '')
    .replace(EMAIL_ADDRESS, '')
    .replace(SCHEME_URL, '')
    .replace(WWW_URL, '')
    .replace(DOMAIN_WITH_PATH, '')
    .replace(BARE_DOMAIN, '');
  return truncate(stripped.replace(/\s+/g, ' ').trim(), maxLength);
}

/** The visitor's name as echoed in the acknowledgement. */
export function sanitiseEchoedName(raw: string): string {
  return sanitiseEchoedText(raw, ECHO_NAME_MAX_LENGTH);
}

/** The visitor's subject as echoed in the acknowledgement. */
export function sanitiseEchoedSubject(raw: string): string {
  return sanitiseEchoedText(raw, ECHO_SUBJECT_MAX_LENGTH);
}
