/**
 * Final6: POST /api/vendors/register refuses a form that was rendered for another business.
 * Real route + real token, claim and binding code. Replaced edges: Firestore (in-memory), secrets,
 * the session cookie, the durable rate limit and mail.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import { addStubs, installStubs, resetState, state } from './payments-qa-harness';

const SECRET = 'fake-registration-token-secret';
const APP_A = 'AppA0000000000000001';
const APP_B = 'AppB0000000000000002';
const COOKIE_NAME = 'vendor_registration_session';
const hooks: { cookie: string | undefined } = { cookie: undefined };

addStubs({
  '@/lib/secrets': { getSecret: (name: string) => (name === 'VENDOR_REGISTRATION_TOKEN_SECRET' ? SECRET : undefined) },
  '@/lib/durable-rate-limit': { consumeDurableRateLimit: async () => ({ state: 'allowed' }) },
  '@/lib/show-window-lookup': {
    resolveShowWindowLookup: async () => () => ({ startDate: new Date('2027-09-23T00:00:00+02:00') }),
  },
  '@/lib/vendor-registration-confirmation': { sendVendorRegistrationConfirmationEmail: async () => undefined },
  '@/lib/vendor-submission-admin-notice': { sendVendorSubmissionAdminNoticeEmail: async () => undefined },
  '@/lib/vendor-stand-payment-notice': { sendVendorStandPaymentNoticeEmail: async () => undefined },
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
const route = require('../../app/api/vendors/register/route') as typeof import('../../app/api/vendors/register/route');
const tokenMod = require('../vendor-registration-token') as typeof import('../vendor-registration-token');
const binding = require('../vendor-register-form-binding') as typeof import('../vendor-register-form-binding');
const cookieMod = require('../vendor-registration-code-verify-handler') as typeof import('../vendor-registration-code-verify-handler');
/* eslint-enable @typescript-eslint/no-require-imports */

assert.equal(cookieMod.VENDOR_REGISTRATION_SESSION_COOKIE_NAME, COOKIE_NAME);

const GENERATION = 0;
const VALID_INPUT = {
  businessName: 'Cape Orchids',
  contactPersonName: 'Jo Grower',
  contactCellPhone: '+27821234567',
  contactEmail: 'jo@example.com',
  productDescription: 'Cattleya hybrids',
  physicalAddress: '1 Orchid Road, Stellenbosch',
  emergencyContactName: 'Sam Grower',
  emergencyContactCellPhone: '+27831234567',
  vendorCategory: ['orchids'],
  boothSize: 'single',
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

function seedApplications(): void {
  for (const id of [APP_A, APP_B]) {
    state.store.seed('vendorApplications', id, {
      status: 'approved',
      deployEnv: 'live',
      registrationCodeGeneration: GENERATION,
    });
  }
}

function sessionFor(applicationId: string, generation: number = GENERATION): string {
  return tokenMod.mintVendorRegistrationToken({
    applicationId,
    secret: SECRET,
    now: new Date(),
    generation,
  }).token;
}

async function register(
  sessionApp: string,
  body: Record<string, unknown>,
  generation: number = GENERATION,
): Promise<Response> {
  hooks.cookie = sessionFor(sessionApp, generation);
  ipCounter += 1;
  return route.POST(
    new NextRequest('http://localhost/api/vendors/register', {
      method: 'POST',
      headers: { host: 'saoc.co.za', 'content-type': 'application/json', 'x-forwarded-for': `10.8.${ipCounter >> 8}.${ipCounter & 255}` },
      body: JSON.stringify(body),
    }),
  );
}

function bindingFor(applicationId: string): string {
  return binding.vendorRegisterFormBinding(SECRET, applicationId);
}

beforeEach(() => {
  resetState();
  state.headers = { host: 'saoc.co.za' };
  hooks.cookie = undefined;
  seedApplications();
});

describe('register route: form binding', () => {
  test('a form rendered for A, sent under B session: 409, no token claim, no write', async () => {
    const response = await register(APP_B, { ...VALID_INPUT, formFor: bindingFor(APP_A) });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'form-session-mismatch' });
    assert.equal(state.store.writes.length, 0);
    assert.equal(state.store.get('vendorApplications', APP_B)?.['registrationTokenConsumedAt'], undefined);
    assert.equal(state.store.all('vendorSubmissions').length, 0);
  });

  test('same application, re-entered after a reissue (newer generation): 201 with the answers kept', async () => {
    const form = bindingFor(APP_B); // rendered before the session expired, at the old generation
    state.store.seed('vendorApplications', APP_B, {
      status: 'approved',
      deployEnv: 'live',
      registrationCodeGeneration: GENERATION + 1,
    });
    const response = await register(APP_B, { ...VALID_INPUT, formFor: form }, GENERATION + 1);
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(state.store.all('vendorSubmissions').length, 1);
  });

  test('a stale session generation is still refused by the claim, not by the binding', async () => {
    state.store.seed('vendorApplications', APP_B, {
      status: 'approved',
      deployEnv: 'live',
      registrationCodeGeneration: GENERATION + 1,
    });
    const response = await register(APP_B, { ...VALID_INPUT, formFor: bindingFor(APP_B) });
    assert.notEqual(response.status, 201);
    assert.equal(state.store.all('vendorSubmissions').length, 0);
  });

  test('a missing binding: 409, no token claim, no write', async () => {
    const response = await register(APP_B, { ...VALID_INPUT });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'form-session-mismatch' });
    assert.equal(state.store.writes.length, 0);
  });

  test('a matching binding registers as before: 201, the token is claimed and the record written', async () => {
    const response = await register(APP_B, { ...VALID_INPUT, formFor: bindingFor(APP_B) });
    assert.equal(response.status, 201, await response.clone().text());
    assert.ok(state.store.get('vendorApplications', APP_B)?.['registrationTokenConsumedAt'] !== undefined);
    const rows = state.store.all('vendorSubmissions');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.data['formFor'], undefined, 'the binding is not stored on the submission');
    assert.equal(state.store.get('vendorApplications', APP_A)?.['registrationTokenConsumedAt'], undefined);
  });
});
