#!/usr/bin/env node
// vendor-payment-confirmation F1 -- A6: every link this feature's vendor-facing email builds
// is composed from a siteUrl/resolveSiteUrl() variable, never a hardcoded domain literal.
// Checked at BOTH the sender module (lib/vendor-payment-confirmation.ts, which must resolve
// siteUrl via deps.siteUrl ?? resolveSiteUrl() -- the same pattern lib/confirmation-email.ts,
// lib/vendor-stand-payment-notification.ts, and app/api/vendors/stand-payment/initiate/route.ts
// all already use, DEFAULT_SITE_URL = 'https://saoc.co.za' / process.env.SITE_URL) and the
// email template (emails/VendorPaymentConfirmation.tsx, which must receive its link as a PROP,
// never construct or hardcode one itself).
//
// ACCEPTED LIMITATION, stated up front rather than chased: this is a SOURCE-TEXT check. It
// proves a link is built FROM the siteUrl variable -- it cannot and does not prove SITE_URL
// itself holds the correct value at runtime. See the golden README's "What this contract does
// NOT prove" -- a hosted.app URL shipped in these emails once already (2026-09-01) because
// SITE_URL itself was wrong in the deployed environment, and every check of this shape stayed
// green throughout that incident, because the variable really was being used correctly; the
// value it held was wrong. Only reading a delivered email (or a runtime assertion against the
// actual resolved process.env.SITE_URL value) can catch that class of defect, and this check
// does not attempt to.
//
// Run as: node contracts/checks/vendor-payment-confirmation/check-links-use-site-url.mjs

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

// A hardcoded literal domain anywhere in either file is an automatic fail -- whether or not a
// siteUrl variable is ALSO present, since a fixed literal existing alongside a real variable is
// exactly how the 2026-09-01 hosted.app incident's sibling defects have looked in this project
// before (see docs/vendor-flow-notifications.md and the golden README's "hosted.app" note).
// The scheme is optional so protocol-relative literals ('//saoc.co.za/x') are caught; the leading
// '//' is still required, so an email address (x@saoc.co.za) or a bare prose mention never matches.
// No exemption for a resolver fallback literal: the resolver (nosUrl / resolveSiteUrl) lives in
// lib/, not in the two files inspected here, so neither file may contain a domain literal at all.
const HARDCODED_DOMAIN_PATTERN = /(?:https?:)?\/\/([a-z0-9-]+\.)*(saoc\.co\.za|web\.app|firebaseapp\.com|run\.app)\b/i;

const KNOWN_BAD_FIXTURE_HARDCODED_SENDER = `
export async function sendVendorPaymentConfirmationEmail(input, deps = {}) {
  const mailer = deps.mailer ?? { send: sendEmail };
  await mailer.send({
    to: input.contactEmail,
    subject: 'x',
    react: VendorPaymentConfirmation({ ...input, showDetailsUrl: 'https://saoc.co.za/national-show' }),
    from: FORMS_FROM_ADDRESS,
  });
}
`;

// Otherwise-clean senders (siteUrl resolved via deps.siteUrl) whose ONLY defect is one literal, so
// only the hardcoded-domain rule can reject them. Apex and protocol-relative forms were once missed.
const cleanSenderWith = (literal) => `
export async function send(input, deps = {}) {
  const siteUrl = mailOriginsFor(input.env).nos;
  return { siteUrl, fallback: '${literal}' };
}
`;
const KNOWN_BAD_LITERALS = [
  'https://saoc.co.za/national-show',
  '//saoc.co.za/national-show',
  '//beta.saoc.co.za/national-show',
];
// An email address and a bare prose mention are not links.
const KNOWN_GOOD_FIXTURE_EMAIL = cleanSenderWith('contact x@saoc.co.za or see saoc.co.za for details');

const KNOWN_GOOD_FIXTURE_SENDER = `
export async function sendVendorPaymentConfirmationEmail(input, deps = {}) {
  const siteUrl = mailOriginsFor(input.env).nos;
  const mailer = deps.mailer ?? { send: sendEmail };
  await mailer.send({
    to: input.contactEmail,
    subject: 'x',
    react: VendorPaymentConfirmation({ ...input, showDetailsUrl: \`\${siteUrl}/national-show\` }),
    from: FORMS_FROM_ADDRESS,
  });
}
`;

// Split F5: the origin comes from the sending record's environment, never from a build-time
// value. The sender must call mailOriginsFor(<something>.env) (the record's stamp) and must not
// reach for any build-time or request-header origin source.
const BUILD_TIME_ORIGIN = /resolveSiteUrl|DEFAULT_SITE_URL|process\.env|NEXT_PUBLIC_[A-Z_]*SITE_URL|\bSITE_URL\b|deps\.siteUrl|\bnosUrl\b|headers\(\)/;
const ENV_FROM_RECORD = /mailOriginsFor\s*\(\s*[A-Za-z_$][\w$]*\.env\s*\)/;

function checkSenderModule(source) {
  const failures = [];
  if (HARDCODED_DOMAIN_PATTERN.test(source)) {
    failures.push('lib/vendor-payment-confirmation.ts contains a hardcoded domain literal instead of building the link from the record environment origins');
  }
  if (BUILD_TIME_ORIGIN.test(source)) {
    failures.push('lib/vendor-payment-confirmation.ts reads a build-time or request origin source (resolveSiteUrl, process.env, SITE_URL, deps.siteUrl, headers()); the link must come from mailOriginsFor(record.env)');
  }
  if (!ENV_FROM_RECORD.test(source)) {
    failures.push('lib/vendor-payment-confirmation.ts never builds its origin with mailOriginsFor(<record>.env)');
  }
  return { clean: failures.length === 0, failures };
}

function checkEmailTemplate(source) {
  const failures = [];
  if (HARDCODED_DOMAIN_PATTERN.test(source)) {
    failures.push('emails/VendorPaymentConfirmation.tsx contains a hardcoded domain literal -- the link must be a prop, never constructed or hardcoded in the template');
  }
  return { clean: failures.length === 0, failures };
}

// Self-test on the sender-module discriminator: must reject the hardcoded fixture, must accept
// the known-good pattern.
const badSelfTest = checkSenderModule(KNOWN_BAD_FIXTURE_HARDCODED_SENDER);
if (badSelfTest.clean) {
  console.error('FAIL (self-test): discriminator accepted a KNOWN-BAD hardcoded-domain fixture -- the discriminator itself is broken.');
  process.exit(1);
}
for (const literal of KNOWN_BAD_LITERALS) {
  const result = checkSenderModule(cleanSenderWith(literal));
  const hardcodedOnly = !result.clean && result.failures.length === 1 && /hardcoded domain literal/.test(result.failures[0]);
  if (!hardcodedOnly) {
    console.error(`FAIL (self-test): an otherwise-clean sender containing ${literal} must fail ONLY on the hardcoded-domain rule. Failures: ${JSON.stringify(result.failures)}`);
    process.exit(1);
  }
}
if (!checkSenderModule(KNOWN_GOOD_FIXTURE_EMAIL).clean) {
  console.error('FAIL (self-test): an email address / bare domain mention was rejected -- false positive.');
  process.exit(1);
}
// Self-test: build-time origin sources and a mailOriginsFor that is not tied to the record must
// still fail, even when mailOriginsFor( appears somewhere in the file (the loosened form passed these).
const KNOWN_BAD_BUILD_TIME = [
  "const a = mailOriginsFor(input.env).nos; const b = process.env.SITE_URL;",
  "const a = mailOriginsFor(input.env).nos; const b = resolveSiteUrl();",
  "const a = mailOriginsFor(input.env).nos; const b = deps.siteUrl;",
  "const a = mailOriginsFor('live').nos;",
  "const a = mailOriginsFor(headerEnv).nos;",
  "const a = mailOriginsFor(input.env).nos; const b = nosUrl();",
];
for (const bad of KNOWN_BAD_BUILD_TIME) {
  if (checkSenderModule(bad).clean) {
    console.error(`FAIL (self-test): discriminator accepted a build-time or untied origin: ${bad}`);
    process.exit(1);
  }
}
const goodSelfTest = checkSenderModule(KNOWN_GOOD_FIXTURE_SENDER);
if (!goodSelfTest.clean) {
  console.error(`FAIL (self-test): discriminator rejected a KNOWN-GOOD fixture that correctly resolves siteUrl -- false positive. Failures: ${JSON.stringify(goodSelfTest.failures)}`);
  process.exit(1);
}

const failures = [];

const senderPath = path.join(REPO_ROOT, 'lib/vendor-payment-confirmation.ts');
if (!existsSync(senderPath)) {
  failures.push(`${senderPath} does not exist.`);
} else {
  const result = checkSenderModule(readFileSync(senderPath, 'utf8'));
  failures.push(...result.failures);
}

const templatePath = path.join(REPO_ROOT, 'emails/VendorPaymentConfirmation.tsx');
if (!existsSync(templatePath)) {
  failures.push(`${templatePath} does not exist.`);
} else {
  const result = checkEmailTemplate(readFileSync(templatePath, 'utf8'));
  failures.push(...result.failures);
}

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.error(`\n${failures.length} assertion(s) failed.`);
  process.exit(1);
}

console.log(
  'PASS: lib/vendor-payment-confirmation.ts builds its origin with mailOriginsFor(record.env) and no build-time source ' +
    'with no hardcoded domain literal; emails/VendorPaymentConfirmation.tsx receives its link ' +
    'as a prop with no hardcoded domain literal. NOTE: this proves the link is built FROM the ' +
    'variable -- it cannot prove SITE_URL itself holds the correct value at runtime.',
);
process.exit(0);
