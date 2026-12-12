/**
 * QA round 3: after the reopen has already replaced the vendor's code, a skipped email (no
 * address) or a failed one must still hand the NEW code and link to the admin, so the vendor is
 * never left without a working code. Drives the REAL POST /api/admin/vendors/[id]/reopen-form
 * through the repo's shared route harness (no CLI flag); only the edges are replaced (Firestore,
 * the admin session, secrets, mail). The code is never logged.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import { addStubs, installStubs, resetState, state } from './live-beta-split/payments-qa-harness';
import {
  notifyVendorOfReopen,
  REOPEN_EMAIL_FAILED_MESSAGE,
  REOPEN_NO_EMAIL_MESSAGE,
} from './vendor-reopen-notify';

const APPLICATION_ID = 'AppReopenMail0000001';
const SUBMISSION_ID = 'SubReopenMail0000001';
const VENDOR_EMAIL = 'jo@example.com';

type MailMode = 'ok' | 'throw';
const mail: { mode: MailMode; sent: Array<{ contactEmail: string; registrationCode: string }> } = {
  mode: 'ok',
  sent: [],
};

addStubs({
  '@/lib/secrets': {
    getSecret: (name: string) => (name === 'VENDOR_REGISTRATION_TOKEN_SECRET' ? 'fake-secret' : undefined),
  },
  '@/lib/admin-auth': {
    getAdminSession: async () => ({ ok: true, decodedToken: { email: 'admin@example.com' } }),
    hasCapability: () => true,
  },
  '@/lib/admin-request-guard': { refuseCrossSiteAdminRequest: () => null },
  '@/lib/show-window-lookup': {
    resolveShowWindowLookup: async () => () => ({ startDate: new Date('2027-09-23T00:00:00+02:00') }),
  },
  '@/lib/vendor-form-reopened-email': {
    sendVendorFormReopenedEmail: async (input: { contactEmail: string; registrationCode: string }) => {
      if (mail.mode === 'throw') {
        // A mailer error that quotes the address and the code: neither may reach the log.
        throw new Error(`send to ${input.contactEmail} with ${input.registrationCode} failed`);
      }
      mail.sent.push({ contactEmail: input.contactEmail, registrationCode: input.registrationCode });
    },
  },
});
installStubs();

/* eslint-disable @typescript-eslint/no-require-imports -- the stubs must be installed before these load */
const route = require('../app/api/admin/vendors/[id]/reopen-form/route') as typeof import('../app/api/admin/vendors/[id]/reopen-form/route');
/* eslint-enable @typescript-eslint/no-require-imports */

const logged: string[] = [];
const originalError = console.error;

beforeEach(() => {
  resetState();
  state.headers = { host: 'saoc.co.za' };
  mail.mode = 'ok';
  mail.sent = [];
  logged.length = 0;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
});

afterEach(() => {
  console.error = originalError;
});

function seed(contactEmail: unknown): void {
  state.store.seed('vendorApplications', APPLICATION_ID, {
    status: 'approved',
    deployEnv: 'live',
    businessName: 'Cape Orchids',
    contactPersonName: 'Jo Grower',
    contactEmail,
    registrationTokenConsumedAt: new Date('2026-12-10T10:00:00Z'),
    registrationCodeId: 'OLDCODE1',
    registrationCodeGeneration: 3,
  });
  state.store.seed('vendorSubmissions', SUBMISSION_ID, {
    deployEnv: 'live',
    applicationId: APPLICATION_ID,
    businessName: 'Cape Orchids',
    contactEmail: VENDOR_EMAIL,
  });
}

async function reopen(): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await route.POST(
    new NextRequest(`http://saoc.co.za/api/admin/vendors/${SUBMISSION_ID}/reopen-form`, {
      method: 'POST',
      headers: { host: 'saoc.co.za' },
    }),
    { params: Promise.resolve({ id: SUBMISSION_ID }) },
  );
  const body: unknown = await response.json();
  assert.equal(typeof body === 'object' && body !== null, true);
  return { status: response.status, body: Object.fromEntries(Object.entries(body ?? {})) };
}

function newCode(): string {
  const code = state.store.get('vendorApplications', APPLICATION_ID)?.['registrationCodeId'];
  assert.equal(typeof code, 'string');
  return String(code);
}

describe('reopen-form hands the new code to the admin when the vendor is not emailed', () => {
  test('a blank email: nothing is sent, and the admin gets the new code and link', async () => {
    seed('   ');
    const { status, body } = await reopen();
    assert.equal(status, 200);
    const code = newCode();
    assert.notEqual(code, 'OLDCODE1', 'the code was replaced');
    assert.equal(body.emailSent, false);
    assert.equal(body.emailError, REOPEN_NO_EMAIL_MESSAGE);
    assert.equal(body.registrationCodeId, code);
    assert.equal(typeof body.registrationLink, 'string');
    assert.match(String(body.registrationLink), new RegExp(code));
    assert.deepEqual(mail.sent, []);
  });

  test('a missing email field behaves the same', async () => {
    seed(undefined);
    const { body } = await reopen();
    assert.equal(body.emailSent, false);
    assert.equal(body.registrationCodeId, newCode());
  });

  test('a mailer that throws: the admin gets the new code and link, and nothing private is logged', async () => {
    seed(VENDOR_EMAIL);
    mail.mode = 'throw';
    const { status, body } = await reopen();
    assert.equal(status, 200);
    const code = newCode();
    assert.equal(body.emailSent, false);
    assert.equal(body.emailError, REOPEN_EMAIL_FAILED_MESSAGE);
    assert.equal(body.registrationCodeId, code);
    assert.match(String(body.registrationLink), new RegExp(code));
    assert.ok(logged.length > 0, 'the failure is logged');
    for (const line of logged) {
      assert.equal(line.includes(code), false, 'the code is never logged');
      assert.equal(line.includes(VENDOR_EMAIL), false, 'the address is never logged');
    }
  });

  test('a sent email: the vendor gets the new code, and the admin answer still carries it', async () => {
    seed(VENDOR_EMAIL);
    const { status, body } = await reopen();
    assert.equal(status, 200);
    const code = newCode();
    assert.deepEqual(mail.sent, [{ contactEmail: VENDOR_EMAIL, registrationCode: code }]);
    assert.equal(body.emailSent, true);
    assert.equal('emailError' in body, false);
    assert.equal(body.registrationCodeId, code);
  });
});

describe('notifyVendorOfReopen', () => {
  const base = { registrationCodeId: 'NEW1', registrationLink: 'https://example.test/r?code=NEW1' };

  test('no address: never sends, says so, returns the code', async () => {
    let sends = 0;
    const answer = await notifyVendorOfReopen({
      ...base,
      contactEmail: '',
      send: async () => {
        sends += 1;
      },
      onSendError: () => assert.fail('no send, no error'),
    });
    assert.equal(sends, 0);
    assert.deepEqual(answer, { success: true, ...base, emailSent: false, emailError: REOPEN_NO_EMAIL_MESSAGE });
  });

  test('a throwing send: reported once, the answer carries the code', async () => {
    const errors: unknown[] = [];
    const answer = await notifyVendorOfReopen({
      ...base,
      contactEmail: ` ${VENDOR_EMAIL} `,
      send: async (to) => {
        assert.equal(to, VENDOR_EMAIL, 'the address is trimmed');
        throw new Error('down');
      },
      onSendError: (error) => errors.push(error),
    });
    assert.equal(errors.length, 1);
    assert.deepEqual(answer, { success: true, ...base, emailSent: false, emailError: REOPEN_EMAIL_FAILED_MESSAGE });
  });
});
