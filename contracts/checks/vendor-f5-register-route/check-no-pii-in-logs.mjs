#!/usr/bin/env node
// F5 (vendor-registration) — design constraint 5, POPIA-relevant: no PII or credential value in
// logs. A console spy captures every console.* call across (a) a deps.write rejection, (b) a
// deps.sendConfirmationEmail rejection, and (c) a 429 rate-limit refusal. None of the captured
// log arguments, stringified, may contain the fixture's businessName, contactEmail,
// contactPersonName, or contactCellPhone values — only field names, generic messages, or error
// type information are permitted. Separately, lib/vendor-registration-confirmation.ts's module
// source is checked to contain zero `console.` call sites at all — it is the only place
// contactEmail is held outside the Firestore document itself.
//
// Defeating mutation: logging the full built VendorSubmission object (e.g.
// `console.error('write failed', built)`) on the write-failure path — the PII-content
// assertion on capture (a) would then fail.
//
// Run as: npx tsx contracts/checks/vendor-f5-register-route/check-no-pii-in-logs.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { handleVendorRegistration } from '../../../lib/vendor-registration-handler.ts';
import { VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS } from '../../../lib/vendor-registration-rate-limit.ts';

const failures = [];
const NOW = new Date('2027-01-05T12:00:00Z');

const VALID_PAYLOAD = {
  businessName: 'Confidential Orchid Growers Pty Ltd',
  contactPersonName: 'Priya Naidoo',
  contactCellPhone: '+27831239876',
  contactEmail: 'priya.naidoo@confidential-orchids.example',
  physicalAddress: '45 Confidential Way, Cape Town, Western Cape, 8001',
  emergencyContactName: 'Sipho Naidoo',
  emergencyContactCellPhone: '+27831230000',
  productDescription: 'Vanda and Phalaenopsis hybrids',
  vendorCategory: ['orchids'],
  boothCount: 1,
  boothSize: 'single',
  powerRequired: true,
  termsAccepted: true,
};

const PII_VALUES = [
  VALID_PAYLOAD.businessName,
  VALID_PAYLOAD.contactEmail,
  VALID_PAYLOAD.contactPersonName,
  VALID_PAYLOAD.contactCellPhone,
];

function stringifyArg(arg) {
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg, Object.getOwnPropertyNames(arg instanceof Error ? arg : arg ?? {}));
  } catch {
    return String(arg);
  }
}

function withConsoleSpy(fn) {
  const captured = [];
  const originals = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
  };
  for (const level of Object.keys(originals)) {
    console[level] = (...args) => {
      captured.push(args.map(stringifyArg).join(' '));
    };
  }
  return fn()
    .then((result) => ({ result, captured }))
    .finally(() => {
      for (const level of Object.keys(originals)) {
        console[level] = originals[level];
      }
    });
}

function assertNoPii(label, captured) {
  const joined = captured.join('\n');
  for (const value of PII_VALUES) {
    if (joined.includes(value)) {
      failures.push(
        `${label}: a captured console call contains the fixture PII value "${value}" -- ` +
          `full captured output: ${JSON.stringify(captured)}.`,
      );
    }
  }
}

// (a) deps.write rejects.
{
  const { captured } = await withConsoleSpy(() =>
    handleVendorRegistration(VALID_PAYLOAD, {
      now: NOW,
      rateLimitKey: 'vendor-register-ip:203.0.113.5',
      getPriorAttempts: () => [],
      recordAttempt: () => {},
      allocateSubmissionId: () => 'write-id-a',
      // Round 1 F2 deps: the id is allocated first, the link is minted for it, and the
      // payment-link email plus its failure flag follow the confirmation email.
      issuePaymentLink: async () => null,
      sendPaymentLinkEmail: async () => {},
      markPaymentLinkEmailFailed: async () => {},
      write: async () => {
        throw new Error('firestore write failed (fixture)');
      },
      sendConfirmationEmail: async () => {},
      onEmailError: () => {},
    }),
  );
  assertNoPii('(a) deps.write rejection', captured);
}

// (b) deps.sendConfirmationEmail rejects.
{
  const emailErrors = [];
  const emailRejection = new Error('resend delivery failed (fixture)');
  const { captured } = await withConsoleSpy(() =>
    handleVendorRegistration(VALID_PAYLOAD, {
      now: NOW,
      rateLimitKey: 'vendor-register-ip:203.0.113.6',
      getPriorAttempts: () => [],
      recordAttempt: () => {},
      allocateSubmissionId: () => 'write-id-b',
      // Round 1 F2 deps: the id is allocated first, the link is minted for it, and the
      // payment-link email plus its failure flag follow the confirmation email.
      issuePaymentLink: async () => null,
      sendPaymentLinkEmail: async () => {},
      markPaymentLinkEmailFailed: async () => {},
      write: async () => {},
      sendConfirmationEmail: async () => {
        throw emailRejection;
      },
      // G1 (vendor-flow-notifications) -- VendorRegistrationHandlerDeps gained this required
      // dep; a resolving fake here so the handler's step 7b (deps.sendAdminNotice, fired
      // unconditionally right after sendConfirmationEmail) doesn't throw "deps.sendAdminNotice
      // is not a function" into this SAME onEmailError callback, masking a real programming
      // error as an ordinary email failure.
      sendAdminNotice: async () => {},
      onEmailError: (error) => {
        emailErrors.push(error);
        // Realistic caller behaviour: log the failure, but never the payload.
        console.error('confirmation email failed', error instanceof Error ? error.message : error);
      },
    }),
  );
  assertNoPii('(b) deps.sendConfirmationEmail rejection', captured);
  // A missing/misnamed dep (e.g. this check omitting sendAdminNotice) throws a second,
  // swallowed TypeError through the same onEmailError callback -- proving onEmailError fired
  // EXACTLY once, with the real sendConfirmationEmail rejection and nothing else, is what
  // makes this a genuine single-failure proof rather than a run masking a second defect.
  if (emailErrors.length !== 1 || emailErrors[0] !== emailRejection) {
    failures.push(
      `(b) onEmailError should have been called exactly once with the real sendConfirmationEmail ` +
        `rejection -- got ${emailErrors.length} call(s): ` +
        `${JSON.stringify(emailErrors.map((e) => (e instanceof Error ? e.message : String(e))))}.`,
    );
  }
}

// (c) 429 rate-limit refusal.
{
  const rateLimitedKey = 'vendor-register-ip:203.0.113.7';
  const priorAttempts = Array.from({ length: VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS }, (_, i) => ({
    key: rateLimitedKey,
    at: new Date(NOW.getTime() - (i + 1) * 60 * 1000),
  }));
  const { captured } = await withConsoleSpy(() =>
    handleVendorRegistration(VALID_PAYLOAD, {
      now: NOW,
      rateLimitKey: rateLimitedKey,
      getPriorAttempts: () => priorAttempts,
      recordAttempt: () => {},
      allocateSubmissionId: () => 'unexpected-write-c',
      // Round 1 F2 deps: the id is allocated first, the link is minted for it, and the
      // payment-link email plus its failure flag follow the confirmation email.
      issuePaymentLink: async () => null,
      sendPaymentLinkEmail: async () => {},
      markPaymentLinkEmailFailed: async () => {},
      write: async () => {},
      sendConfirmationEmail: async () => {},
      onEmailError: () => {},
    }),
  );
  assertNoPii('(c) 429 rate-limit refusal', captured);
}

// (d) Static source check: lib/vendor-registration-confirmation.ts must contain zero
// `console.` call sites anywhere in its body.
{
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const sourcePath = join(__dirname, '../../../lib/vendor-registration-confirmation.ts');
  const source = readFileSync(sourcePath, 'utf8');
  if (/console\s*\./.test(source)) {
    failures.push(
      '(d) lib/vendor-registration-confirmation.ts contains a `console.` call site -- ' +
        'this module holds contactEmail/businessName outside the Firestore document and must ' +
        'never log anything.',
    );
  }
}

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.error(`\n${failures.length} assertion(s) failed.`);
  process.exit(1);
}

console.log(
  'PASS: no captured console.* call across a write rejection, an email rejection, or a 429 ' +
    'refusal contains the fixture\'s businessName/contactEmail/contactPersonName/contactCellPhone ' +
    'values, and lib/vendor-registration-confirmation.ts contains zero console.* call sites.',
);
process.exit(0);
