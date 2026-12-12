/**
 * QA round 2/3: a session issued for a reopened (correction) window must never reach the CREATE
 * route. This drives the REAL POST /api/vendors/register with the full registration body (a
 * triple stand with the most tables and chairs) for a reopened application of each record shape, and
 * proves it is refused with nothing written. An unregistered application is the control: the same
 * body registers (201).
 *
 * No CLI flag is needed: the edges (Firestore, secrets, the session cookie, the durable rate
 * limit, mail) are replaced through the repo's shared route harness
 * (lib/live-beta-split/payments-qa-harness.ts), as lib/live-beta-split/
 * vendor-register-form-binding-route.test.ts does. Runs under plain `tsx --test`.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import { addStubs, installStubs, resetState, state } from './live-beta-split/payments-qa-harness';

const SECRET = 'fake-registration-token-secret';
const APPLICATION_ID = 'AppReopen00000000001';
const COOKIE_NAME = 'vendor_registration_session';
const GENERATION = 3;
const EARLIER = new Date('2026-12-10T10:00:00Z');
const REOPENED_AT = new Date('2026-12-12T10:00:00Z');
const hooks: { cookie: string | undefined } = { cookie: undefined };

addStubs({
  '@/lib/secrets': {
    getSecret: (name: string) => (name === 'VENDOR_REGISTRATION_TOKEN_SECRET' ? SECRET : undefined),
  },
  '@/lib/durable-rate-limit': { consumeDurableRateLimit: async () => ({ state: 'allowed' }) },
  '@/lib/show-window-lookup': {
    resolveShowWindowLookup: async () => () => ({ startDate: new Date('2027-09-23T00:00:00+02:00') }),
  },
  '@/lib/vendor-registration-confirmation': { sendVendorRegistrationConfirmationEmail: async () => undefined },
  '@/lib/vendor-submission-admin-notice': { sendVendorSubmissionAdminNoticeEmail: async () => undefined },
  '@/lib/vendor-stand-payment-notice': { sendVendorStandPaymentNoticeEmail: async () => undefined },
  '@/lib/vendor-email-mismatch-notice': { sendVendorEmailMismatchNotice: async () => undefined },
  'next/headers': {
    headers: async () => new Headers(state.headers),
    cookies: async () => ({
      delete: () => undefined,
      get: (name: string) => (name === COOKIE_NAME && hooks.cookie ? { value: hooks.cookie } : undefined),
      getAll: () => [],
    }),
  },
});
installStubs();

/* eslint-disable @typescript-eslint/no-require-imports -- the stubs must be installed before these load */
const route = require('../app/api/vendors/register/route') as typeof import('../app/api/vendors/register/route');
const tokenMod = require('./vendor-registration-token') as typeof import('./vendor-registration-token');
const binding = require('./vendor-register-form-binding') as typeof import('./vendor-register-form-binding');
const cookieMod = require('./vendor-registration-code-verify-handler') as typeof import('./vendor-registration-code-verify-handler');
/* eslint-enable @typescript-eslint/no-require-imports */

assert.equal(cookieMod.VENDOR_REGISTRATION_SESSION_COOKIE_NAME, COOKIE_NAME);

/** The whole registration body a vendor could send, with a bigger stand than they paid for. */
const FULL_BODY = {
  businessName: 'Cape Orchids',
  contactPersonName: 'Jo Grower',
  contactCellPhone: '+27821234567',
  contactEmail: 'jo@example.com',
  productDescription: 'Cattleya hybrids',
  physicalAddress: '1 Orchid Road, Stellenbosch',
  emergencyContactName: 'Sam Grower',
  emergencyContactCellPhone: '+27831234567',
  vendorCategory: ['orchids'],
  boothSize: 'triple',
  tableCount: 4,
  chairCount: 12,
  powerRequired: false,
  staffCount: 2,
  bringsGasEquipment: false,
  paymentMethodsAccepted: [],
  wasteTypes: [],
  termsAccepted: true,
  signatureFullName: 'Jo Grower',
  storageRiskAcknowledged: false,
  tradingNameSameAsBusiness: false,
  postalAddressSameAsPhysical: false,
};

let ipCounter = 0;

async function register(): Promise<Response> {
  hooks.cookie = tokenMod.mintVendorRegistrationToken({
    applicationId: APPLICATION_ID,
    secret: SECRET,
    now: new Date(),
    generation: GENERATION,
  }).token;
  ipCounter += 1;
  return route.POST(
    new NextRequest('http://localhost/api/vendors/register', {
      method: 'POST',
      headers: {
        host: 'saoc.co.za',
        'content-type': 'application/json',
        'x-forwarded-for': `10.9.${ipCounter >> 8}.${ipCounter & 255}`,
      },
      body: JSON.stringify({
        ...FULL_BODY,
        formFor: binding.vendorRegisterFormBinding(SECRET, APPLICATION_ID),
      }),
    }),
  );
}

function seedApplication(extra: Record<string, unknown>): void {
  state.store.seed('vendorApplications', APPLICATION_ID, {
    status: 'approved',
    deployEnv: 'live',
    contactEmail: 'jo@example.com',
    registrationCodeGeneration: GENERATION,
    ...extra,
  });
}

const REOPENED = {
  editReopenedAt: REOPENED_AT,
  editCompletedAt: null,
  editSubmissionId: 'SubOriginal000000001',
};

beforeEach(() => {
  resetState();
  state.headers = { host: 'saoc.co.za' };
  hooks.cookie = undefined;
});

describe('POST /api/vendors/register refuses every correction session', () => {
  const shapes: Array<[string, Record<string, unknown>]> = [
    ['token stamp', { registrationTokenConsumedAt: EARLIER }],
    ['older code stamp only', { registrationCodeConsumedAt: EARLIER }],
  ];
  for (const [label, shape] of shapes) {
    test(`${label}, reopened: the full body with a triple stand is refused and nothing is written`, async () => {
      seedApplication({ ...shape, ...REOPENED });
      const before = JSON.stringify(state.store.get('vendorApplications', APPLICATION_ID));
      const response = await register();
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: 'This registration link is no longer valid.' });
      assert.deepEqual(state.store.writes, []);
      assert.equal(state.store.all('vendorSubmissions').length, 0);
      assert.equal(JSON.stringify(state.store.get('vendorApplications', APPLICATION_ID)), before);
    });
  }

  test('control: an approved application that has not registered registers with the same body', async () => {
    seedApplication({});
    const response = await register();
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(state.store.all('vendorSubmissions').length, 1);
  });
});
