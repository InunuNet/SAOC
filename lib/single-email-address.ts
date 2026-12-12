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

// Stricter variant for the vendor registration email, which is later echoed (masked) in a notice
// to the application's own address. The domain must be a real hostname: labels of letters,
// digits and hyphens, at least one dot, no `/` and no `:`, so `a@https://evil.example/login`
// cannot pass. Plus-addressing and subdomains (`x+tag@mail.co.za`) still pass.
export const HOSTNAME_EMAIL_PATTERN = new RegExp(
  `^[^${FORBIDDEN}]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`,
  'i',
);
