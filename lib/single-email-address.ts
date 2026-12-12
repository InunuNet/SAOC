// One shared shape for "exactly one email address" on every public form that sends an
// acknowledgement to the address typed in. The old pattern (anything without whitespace or `@`
// around one `@` and a dot) accepted `a@b.co,c@d.co`, which an email API can treat as two
// recipients, turning an acknowledgement into mail sent to addresses the submitter chose.
// `\s` already covers space, tab, CR and LF; the rest of the class is the list separators,
// angle brackets and quotes used in `Name <a@b.co>` and `"a,b"@c.co` display forms.

const FORBIDDEN = String.raw`\s@,;<>"`;

export const SINGLE_EMAIL_PATTERN = new RegExp(
  `^[^${FORBIDDEN}]+@[^${FORBIDDEN}]+\\.[^${FORBIDDEN}]+$`,
);

// One hostname label: letters (any script, so `bücher.de` works), digits, underscores (real
// mail hosts such as `my_host.co.za` exist) and inner hyphens; never a leading or trailing hyphen.
const DOMAIN_LABEL = String.raw`[\p{L}\p{N}_](?:[\p{L}\p{N}_-]*[\p{L}\p{N}_])?`;

// Stricter variant used by every vendor and plant-entry form, client and server alike, because
// the address is later echoed (masked) in a notice to the application's own address. The domain
// must be a real hostname: at least one dot, no `/`, `:`, `?`, `#`, second `@`, space or comma, so
// `a@https://evil.example/login` cannot pass. Plus-addressing and subdomains (`x+tag@mail.co.za`)
// still pass.
export const HOSTNAME_EMAIL_PATTERN = new RegExp(
  `^[^${FORBIDDEN}]+@(?:${DOMAIN_LABEL}\\.)+${DOMAIN_LABEL}$`,
  'u',
);

const TRAILING_DOTS = /\.+$/;

/**
 * An email address as typed, ready to validate and store: surrounding whitespace removed, then
 * any full stops at the very end (a common typo after pasting from a sentence). Both the browser
 * forms and the server run this before testing the pattern, so they cannot disagree.
 */
export function normaliseEmailInput(raw: string): string {
  return raw.trim().replace(TRAILING_DOTS, '');
}

/** As normaliseEmailInput, but an absent value stays absent (the builders strip undefined). */
export function normaliseOptionalEmail(raw: string): string;
export function normaliseOptionalEmail(raw: string | undefined): string | undefined;
export function normaliseOptionalEmail(raw: string | undefined): string | undefined {
  return raw === undefined ? undefined : normaliseEmailInput(raw);
}

/** True when the normalised input is exactly one hostname-style address. */
export function isHostnameEmail(raw: string): boolean {
  return HOSTNAME_EMAIL_PATTERN.test(normaliseEmailInput(raw));
}
