// Run as: tsx --test --experimental-test-module-mocks lib/vendor-register-route-closed.test.ts
//
// QA round 2: a session issued for a reopened (correction) window must never reach the CREATE
// route. These tests drive the real POST /api/vendors/register with the full registration body
// (boothSize 'triple') for a reopened application of each record shape, and prove it is refused
// with nothing written. Only the edges are replaced: the cookie store, Firestore, the Admin
// initialiser, the durable rate limiter and the secret lookup.

import assert from 'node:assert/strict';
import { before, beforeEach, describe, it, mock } from 'node:test';

const SECRET = 'route-closed-test-secret-0123456789abcdef';
const APPLICATION_ID = 'app1';
const HOST = 'beta.nos.saoc.co.za';
const NOW = new Date('2026-12-12T10:00:00Z');
const EARLIER = new Date('2026-12-10T10:00:00Z');
const GENERATION = 3;

type Data = Record<string, unknown>;

interface Write {
  kind: string;
  path: string;
}

const docs = new Map<string, Data>();
const writes: Write[] = [];
let sessionCookie = '';
/** Makes a transaction write fail after it is recorded, so a test can stop at the claim. */
let stopAtClaim = false;

function docRef(path: string) {
  return {
    id: path.split('/').pop() ?? '',
    path,
    get: async () => ({
      exists: docs.has(path),
      id: path.split('/').pop() ?? '',
      data: () => docs.get(path),
    }),
    update: async () => {
      writes.push({ kind: 'update', path });
    },
    set: async () => {
      writes.push({ kind: 'set', path });
    },
    create: async () => {
      writes.push({ kind: 'create', path });
    },
  };
}

const fakeDb = {
  collection: (name: string) => ({
    doc: (id?: string) => docRef(`${name}/${id ?? 'new-submission'}`),
  }),
  runTransaction: async <T>(
    body: (transaction: {
      get(ref: { path: string }): Promise<{ exists: boolean; data(): Data | undefined }>;
      update(ref: { path: string }, data: Data): void;
    }) => Promise<T>,
  ): Promise<T> =>
    body({
      get: async (ref) => ({ exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
      update: (ref) => {
        writes.push({ kind: 'transaction.update', path: ref.path });
        if (stopAtClaim) throw new Error('stopped at the claim');
      },
    }),
};

type RouteModule = typeof import('../app/api/vendors/register/route');
let POST: RouteModule['POST'];
let mintToken: typeof import('./vendor-registration-token')['mintVendorRegistrationToken'];
let formBinding: typeof import('./vendor-register-form-binding')['vendorRegisterFormBinding'];
let cookieName = '';

before(async () => {
  const realFirestore = await import('firebase-admin/firestore');
  mock.module('firebase-admin/firestore', {
    namedExports: { ...realFirestore, getFirestore: () => fakeDb },
  });
  const realHeaders = await import('next/headers');
  mock.module('next/headers', {
    namedExports: {
      ...realHeaders,
      cookies: async () => ({
        get: (name: string) => (name === cookieName && sessionCookie ? { value: sessionCookie } : undefined),
        delete: () => {},
      }),
    },
  });
  const realAdmin = await import('./firebase-admin');
  mock.module(new URL('./firebase-admin.ts', import.meta.url).href, {
    namedExports: { ...realAdmin, initAdmin: () => ({}) },
  });
  const realLimiter = await import('./durable-rate-limit');
  mock.module(new URL('./durable-rate-limit.ts', import.meta.url).href, {
    namedExports: { ...realLimiter, consumeDurableRateLimit: async () => ({ state: 'allowed' }) },
  });
  const realSecrets = await import('./secrets');
  mock.module(new URL('./secrets.ts', import.meta.url).href, {
    namedExports: {
      ...realSecrets,
      getSecret: (name: string) => (name === 'VENDOR_REGISTRATION_TOKEN_SECRET' ? SECRET : undefined),
    },
  });

  ({ mintVendorRegistrationToken: mintToken } = await import('./vendor-registration-token'));
  ({ vendorRegisterFormBinding: formBinding } = await import('./vendor-register-form-binding'));
  ({ VENDOR_REGISTRATION_SESSION_COOKIE_NAME: cookieName } = await import(
    './vendor-registration-code-verify-handler'
  ));
  ({ POST } = await import('../app/api/vendors/register/route'));
});

beforeEach(() => {
  docs.clear();
  writes.length = 0;
  stopAtClaim = false;
  sessionCookie = mintToken({
    applicationId: APPLICATION_ID,
    secret: SECRET,
    now: new Date(),
    generation: GENERATION,
  }).token;
});

/** The whole registration body a vendor could send, with a bigger stand than they paid for. */
function fullBody(): Data {
  return {
    businessName: 'Cape Orchids',
    contactPersonName: 'Jo Grower',
    contactCellPhone: '+27821234567',
    contactEmail: 'jo@example.com',
    productDescription: 'Cattleya hybrids',
    physicalAddressParts: {
      street: '1 Orchid Road',
      line2: '',
      suburb: '',
      city: 'Stellenbosch',
      province: 'Western Cape',
      postalCode: '7600',
    },
    emergencyContactName: 'Sam Grower',
    emergencyContactCellPhone: '+27831234567',
    vendorCategory: ['orchids'],
    powerRequired: false,
    boothSize: 'triple',
    tableCount: 6,
    chairCount: 6,
    staffCount: 2,
    bringsGasEquipment: false,
    paymentMethodsAccepted: [],
    wasteTypes: [],
    termsAccepted: true,
    signatureFullName: 'Jo Grower',
    storageRiskAcknowledged: false,
    tradingNameSameAsBusiness: false,
    postalAddressSameAsPhysical: true,
    countryOfBusinessRegistration: 'South Africa',
    formFor: formBinding(SECRET, APPLICATION_ID),
  };
}

function request(body: Data): Parameters<RouteModule['POST']>[0] {
  const init = {
    method: 'POST',
    headers: { host: HOST, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
  // Test double: the route reads only headers, the body stream and the URL of a NextRequest.
  return new Request(`https://${HOST}/api/vendors/register`, init) as Parameters<RouteModule['POST']>[0];
}

const SHAPES: Array<[string, Data]> = [
  ['token stamp', { registrationTokenConsumedAt: EARLIER }],
  ['older code stamp only', { registrationCodeConsumedAt: EARLIER }],
];

describe('POST /api/vendors/register refuses every correction session', () => {
  for (const [label, shape] of SHAPES) {
    it(`${label}, reopened: the full body with a triple stand is refused and nothing is written`, async () => {
      docs.set(`vendorApplications/${APPLICATION_ID}`, {
        status: 'approved',
        contactEmail: 'jo@example.com',
        registrationCodeGeneration: GENERATION,
        editReopenedAt: NOW,
        editCompletedAt: null,
        editSubmissionId: 'sub1',
        ...shape,
      });
      const response = await POST(request(fullBody()));
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: 'This registration link is no longer valid.' });
      assert.deepEqual(writes, []);
    });
  }

  it('an approved application that has not registered still gets past the gate', async () => {
    docs.set(`vendorApplications/${APPLICATION_ID}`, {
      status: 'approved',
      contactEmail: 'jo@example.com',
      registrationCodeGeneration: GENERATION,
    });
    // Stops at the claim: nothing past it (submission write, emails) runs in this test.
    stopAtClaim = true;
    const response = await POST(request(fullBody()));
    assert.equal(response.status, 403);
    assert.equal(
      writes.some((write) => write.kind === 'transaction.update'),
      true,
      'the single-use claim was reached, so the refusal above is the new gate, not a broken harness',
    );
  });
});
