import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  handleVendorRegistration,
  type IssuedPaymentLink,
  type VendorRegistrationDocument,
  type VendorRegistrationHandlerDeps,
} from './vendor-registration-handler.ts';
import { buildStandPaymentLinkRecord } from './vendor-stand-payment-link.ts';

const NOW = new Date('2026-12-09T10:00:00+02:00');
const ID = 'Sub0000000000000000A';
const LINK_EXPIRY = new Date('2027-12-01T00:00:00Z');
const PAYMENT_URL = 'https://nos.example/pay?token=x';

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
  staffCount: 2,
  bringsGasEquipment: false,
  powerRequired: false,
  paymentMethodsAccepted: [],
  wasteTypes: [],
  termsAccepted: true,
  signatureFullName: 'Jo Grower',
  storageRiskAcknowledged: false,
  tradingNameSameAsBusiness: false,
  postalAddressSameAsPhysical: false,
};

type DepName = keyof VendorRegistrationHandlerDeps;

interface Harness {
  deps: VendorRegistrationHandlerDeps;
  order: DepName[];
  written: Array<{ id: string; doc: VendorRegistrationDocument }>;
  marked: string[];
  errors: unknown[];
  link: IssuedPaymentLink;
}

function harness(overrides: Partial<VendorRegistrationHandlerDeps> = {}): Harness {
  const order: DepName[] = [];
  const written: Harness['written'] = [];
  const marked: string[] = [];
  const errors: unknown[] = [];
  const link: IssuedPaymentLink = {
    record: buildStandPaymentLinkRecord({
      nonce: 'n'.repeat(32),
      issuedAt: NOW,
      expiresAt: LINK_EXPIRY,
      issuedBy: null,
    }),
    paymentUrl: PAYMENT_URL,
  };
  const deps: VendorRegistrationHandlerDeps = {
    now: NOW,
    rateLimitKey: 'k',
    getPriorAttempts: () => [],
    recordAttempt: () => {},
    allocateSubmissionId: () => {
      order.push('allocateSubmissionId');
      return ID;
    },
    issuePaymentLink: async () => {
      order.push('issuePaymentLink');
      return link;
    },
    attachMarketingAssets: async () => {
      order.push('attachMarketingAssets');
      return { ok: true, patch: {}, promotedPaths: [] };
    },
    discardPromotedAssets: async () => {
      order.push('discardPromotedAssets');
    },
    write: async (id, doc) => {
      order.push('write');
      written.push({ id, doc });
    },
    sendConfirmationEmail: async () => {
      order.push('sendConfirmationEmail');
    },
    sendPaymentLinkEmail: async () => {
      order.push('sendPaymentLinkEmail');
    },
    markPaymentLinkEmailFailed: async (id) => {
      order.push('markPaymentLinkEmailFailed');
      marked.push(id);
    },
    sendAdminNotice: async () => {
      order.push('sendAdminNotice');
    },
    onEmailError: (error) => {
      errors.push(error);
    },
    ...overrides,
  };
  return { deps, order, written, marked, errors, link };
}

/** Wraps a dep so its call is recorded in `order` before it runs a custom behaviour. */
function recorded<K extends DepName>(
  h: Harness,
  name: K,
  behaviour: VendorRegistrationHandlerDeps[K],
): Partial<VendorRegistrationHandlerDeps> {
  const fn = (...args: unknown[]) => {
    h.order.push(name);
    return (behaviour as (...a: unknown[]) => unknown)(...args);
  };
  return { [name]: fn } as Partial<VendorRegistrationHandlerDeps>;
}

function count(h: Harness, name: DepName): number {
  return h.order.filter((entry) => entry === name).length;
}

describe('handleVendorRegistration: automatic payment link', () => {
  it('L1 creates an approved submission with the link record and mails in order', async () => {
    const h = harness();
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { success: true, id: ID, paymentUrl: PAYMENT_URL, paymentLinkEmailed: true });
    assert.equal(count(h, 'issuePaymentLink'), 1, 'one mint');
    assert.equal(count(h, 'sendPaymentLinkEmail'), 1, 'one email');
    assert.equal(h.written.length, 1);
    assert.equal(h.written[0].id, ID);
    const doc = h.written[0].doc;
    assert.equal(doc.status, 'approved');
    assert.equal(doc.approvalSource, 'automatic-on-submit');
    assert.equal(doc.approvedAt?.getTime(), NOW.getTime());
    assert.deepEqual(doc.standPaymentLink, h.link.record);
    assert.deepEqual(h.order, [
      'allocateSubmissionId',
      'issuePaymentLink',
      'write',
      'sendConfirmationEmail',
      'sendPaymentLinkEmail',
      'sendAdminNotice',
    ]);
    for (const value of Object.values(doc)) assert.notEqual(value, undefined);
    assert.equal(JSON.stringify(res.body).includes(h.link.record.nonce), false);
    // 10 Dec: the vendor who just submitted gets their own link back (the pay-now button): the
    // same URL that was mailed, never a second mint. Only the stored record's secret stays out.
    assert.equal(JSON.stringify(res.body).includes(PAYMENT_URL), true);
  });

  it('mails the vendor the URL for the contact on the submission, once', async () => {
    const sent: unknown[] = [];
    const h = harness({
      sendPaymentLinkEmail: async (input) => {
        sent.push(input);
      },
    });
    await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.deepEqual(sent, [
      {
        businessName: 'Cape Orchids',
        contactPersonName: 'Jo Grower',
        contactEmail: 'jo@example.com',
        paymentUrl: PAYMENT_URL,
        amount: null,
      },
    ]);
  });

  it('passes the quoted total to the payment-link email, and a failing quote still sends it', async () => {
    const sent: Array<{ amount: number | null }> = [];
    const h = harness({
      sendPaymentLinkEmail: async (input) => {
        sent.push(input);
      },
    });
    h.deps.quoteOrderAmount = async () => 7620;
    await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    h.deps.quoteOrderAmount = async () => {
      throw new Error('no show window');
    };
    await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.deepEqual(sent.map((entry) => entry.amount), [7620, null]);
  });

  it('L2 a failed payment-link email still returns 201, flags the row and notifies admin', async () => {
    const boom = new Error('mail down');
    const h = harness();
    Object.assign(h.deps, recorded(h, 'sendPaymentLinkEmail', async () => { throw boom; }));
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.deepEqual(
      res.body,
      { success: true, id: ID, paymentUrl: PAYMENT_URL, paymentLinkEmailed: false },
      'the flag is false and carries no error detail',
    );
    assert.deepEqual(h.marked, [ID]);
    assert.equal(count(h, 'sendAdminNotice'), 1);
    assert.ok(h.errors.includes(boom));
  });

  it('L3 an unset secret writes a null link, sends no link email and flags the row', async () => {
    const h = harness({ issuePaymentLink: async () => null });
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { success: true, id: ID }, 'no link means no pay-now link');
    assert.equal(h.written[0].doc.standPaymentLink, null);
    assert.equal(count(h, 'sendPaymentLinkEmail'), 0);
    assert.deepEqual(h.marked, [ID]);
  });

  it('L4 a throwing mint behaves like no secret', async () => {
    const h = harness({
      issuePaymentLink: async () => {
        throw new Error('mint');
      },
    });
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.equal(h.written[0].doc.standPaymentLink, null);
    assert.equal(count(h, 'sendPaymentLinkEmail'), 0);
    assert.deepEqual(h.marked, [ID]);
  });

  it('L5 a failed write returns 500 and sends and marks nothing', async () => {
    const h = harness({
      write: async () => {
        throw new Error('firestore');
      },
    });
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 500);
    for (const name of [
      'sendConfirmationEmail',
      'sendPaymentLinkEmail',
      'markPaymentLinkEmailFailed',
      'sendAdminNotice',
    ] as const) {
      assert.equal(count(h, name), 0, name);
    }
  });

  it('L6 invalid input returns 400 before an id is allocated or a link minted', async () => {
    const h = harness();
    const res = await handleVendorRegistration({ ...VALID_INPUT, businessName: '' }, h.deps);
    assert.equal(res.status, 400);
    assert.deepEqual(h.order, []);
  });

  it('L7 a failing mark-failed write still returns 201 and sends the admin notice', async () => {
    const h = harness({
      sendPaymentLinkEmail: async () => {
        throw new Error('mail');
      },
      markPaymentLinkEmailFailed: async () => {
        throw new Error('firestore');
      },
    });
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.equal(count(h, 'sendAdminNotice'), 1);
  });

  it('L8 a body cannot choose its status, approval fields or link record', async () => {
    const h = harness();
    const res = await handleVendorRegistration(
      {
        ...VALID_INPUT,
        status: 'rejected',
        approvalSource: 'x',
        approvedAt: '2020-01-01',
        standPaymentLink: { nonce: 'evil', revokedAt: null },
        standPaymentLinkEmailFailedAt: '2020-01-01',
      },
      h.deps,
    );
    assert.equal(res.status, 201);
    const doc = h.written[0].doc;
    assert.equal(doc.status, 'approved');
    assert.equal(doc.approvalSource, 'automatic-on-submit');
    assert.equal(doc.approvedAt?.getTime(), NOW.getTime());
    assert.deepEqual(doc.standPaymentLink, h.link.record);
    assert.equal('standPaymentLinkEmailFailedAt' in doc, false);
  });

  it('a rejected confirmation email does not stop the link email', async () => {
    const h = harness();
    Object.assign(h.deps, recorded(h, 'sendConfirmationEmail', async () => { throw new Error('x'); }));
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.equal(count(h, 'sendPaymentLinkEmail'), 1);
    assert.equal(h.marked.length, 0);
  });

  it('a rate-limited call allocates, mints and writes nothing', async () => {
    const h = harness({
      getPriorAttempts: () =>
        Array.from({ length: 50 }, () => ({ key: 'k', at: NOW })),
    });
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 429);
    assert.deepEqual(h.order, []);
  });
});

describe('handleVendorRegistration: staged marketing assets (round 1 F6)', () => {
  const LOGO_REF = `logo.${'a'.repeat(32)}.png`;

  it('merges the attach patch into the one create, after allocation and before write', async () => {
    const h = harness({
      attachMarketingAssets: async (id, refs) => {
        h.order.push('attachMarketingAssets');
        assert.equal(id, ID);
        assert.deepEqual(refs, { logo: LOGO_REF });
        return {
          ok: true,
          patch: { logoPath: `vendor-marketing/${ID}/${LOGO_REF}`, logoUploadedAt: NOW },
          promotedPaths: [`vendor-marketing/${ID}/${LOGO_REF}`],
        };
      },
    });
    const res = await handleVendorRegistration(
      { ...VALID_INPUT, marketingAssets: { logo: LOGO_REF } },
      h.deps,
    );
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { success: true, id: ID, paymentUrl: PAYMENT_URL, paymentLinkEmailed: true });
    assert.equal(h.written.length, 1);
    assert.equal(h.written[0].doc.logoPath, `vendor-marketing/${ID}/${LOGO_REF}`);
    const order = h.order.filter((n) => n !== 'attachMarketingAssets');
    assert.ok(h.order.indexOf('attachMarketingAssets') > h.order.indexOf('allocateSubmissionId'));
    assert.ok(h.order.indexOf('attachMarketingAssets') < h.order.indexOf('write'));
    assert.ok(order.includes('write'));
  });

  it('three staged refs in one submission are all promoted and all written (D1)', async () => {
    const refs = {
      logo: LOGO_REF,
      'product-photo-1': `product-photo-1.${'b'.repeat(32)}.jpg`,
      'product-photo-2': `product-photo-2.${'c'.repeat(32)}.webp`,
    };
    const fields = {
      logo: 'logo',
      'product-photo-1': 'productPhoto1',
      'product-photo-2': 'productPhoto2',
    } as const;
    const h = harness({
      attachMarketingAssets: async (id, got) => {
        assert.deepEqual(got, refs);
        const patch: Record<string, string | Date> = {};
        const promotedPaths: string[] = [];
        for (const [slot, ref] of Object.entries(got)) {
          const target = `vendor-marketing/${id}/${ref}`;
          patch[`${fields[slot as keyof typeof fields]}Path`] = target;
          promotedPaths.push(target);
        }
        return { ok: true, patch, promotedPaths };
      },
    });
    const res = await handleVendorRegistration({ ...VALID_INPUT, marketingAssets: refs }, h.deps);
    assert.equal(res.status, 201);
    const doc = h.written[0].doc as unknown as Record<string, unknown>;
    assert.equal(doc.logoPath, `vendor-marketing/${ID}/${refs.logo}`);
    assert.equal(doc.productPhoto1Path, `vendor-marketing/${ID}/${refs['product-photo-1']}`);
    assert.equal(doc.productPhoto2Path, `vendor-marketing/${ID}/${refs['product-photo-2']}`);
  });

  it('no refs: attach is not called and no asset fields are written', async () => {
    const h = harness();
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.equal(count(h, 'attachMarketingAssets'), 0);
    assert.equal('logoPath' in h.written[0].doc, false);
  });

  it('an invalid ref is a 400 and attach is never called', async () => {
    const h = harness();
    for (const bad of [
      { logo: '../x.png' },
      { logo: `product-photo-1.${'a'.repeat(32)}.png` },
      { logo: 'vendor-marketing/other/logo.png' },
      { unknown: LOGO_REF },
      [LOGO_REF],
      'logo',
    ]) {
      const res = await handleVendorRegistration({ ...VALID_INPUT, marketingAssets: bad }, h.deps);
      assert.equal(res.status, 400);
    }
    assert.equal(count(h, 'attachMarketingAssets'), 0);
    assert.equal(h.written.length, 0);
  });

  it('an attach failure is a 400 and nothing is written or mailed', async () => {
    const h = harness({
      attachMarketingAssets: async () => ({ ok: false, error: 'file missing' }),
    });
    const res = await handleVendorRegistration(
      { ...VALID_INPUT, marketingAssets: { logo: LOGO_REF } },
      h.deps,
    );
    assert.equal(res.status, 400);
    assert.deepEqual((res.body as { fieldErrors?: string[] }).fieldErrors, ['marketingAssets file missing']);
    assert.equal(h.written.length, 0);
    assert.equal(count(h, 'sendConfirmationEmail'), 0);
  });

  it('a failed write deletes the promoted copies', async () => {
    const discarded: string[][] = [];
    const h = harness({
      attachMarketingAssets: async () => ({
        ok: true,
        patch: { logoPath: 'p' },
        promotedPaths: ['p'],
      }),
      write: async () => {
        throw new Error('boom');
      },
      discardPromotedAssets: async (paths) => {
        discarded.push(paths);
      },
    });
    const res = await handleVendorRegistration(
      { ...VALID_INPUT, marketingAssets: { logo: LOGO_REF } },
      h.deps,
    );
    assert.equal(res.status, 500);
    assert.deepEqual(discarded, [['p']]);
  });
});

describe('handleVendorRegistration: registration email differs from the application', () => {
  function mismatchHarness(applicationEmail: string | null) {
    const notices: Array<{ businessName: string; applicationEmail: string; registrationEmail: string }> = [];
    const adminFlags: boolean[] = [];
    const h = harness({
      applicationEmail,
      sendEmailMismatchNotice: async (input) => {
        notices.push(input);
      },
      sendAdminNotice: async (input) => {
        adminFlags.push(input.emailMismatch);
      },
    });
    return { h, notices, adminFlags };
  }

  it('E1 a different email notifies the application address, flags the doc and the admin notice', async () => {
    const { h, notices, adminFlags } = mismatchHarness('original@example.com');
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.deepEqual(notices, [
      { businessName: 'Cape Orchids', applicationEmail: 'original@example.com', registrationEmail: 'jo@example.com' },
    ]);
    assert.deepEqual(adminFlags, [true]);
    assert.equal(h.written[0].doc.contactEmailMismatch, true);
  });

  it('E2 the same email in another case or with spaces sends nothing and flags false', async () => {
    const { h, notices, adminFlags } = mismatchHarness('  JO@Example.com ');
    await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(notices.length, 0);
    assert.deepEqual(adminFlags, [false]);
    assert.equal(h.written[0].doc.contactEmailMismatch, false);
  });

  it('E3 an unreadable application email is not a mismatch', async () => {
    const { h, notices } = mismatchHarness(null);
    await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(notices.length, 0);
    assert.equal(h.written[0].doc.contactEmailMismatch, false);
  });

  it('E4 the payment link is still emailed first, and a failing notice never changes the response', async () => {
    const h = harness({
      applicationEmail: 'original@example.com',
      sendEmailMismatchNotice: async () => {
        throw new Error('resend down');
      },
    });
    const res = await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { success: true, id: ID, paymentUrl: PAYMENT_URL, paymentLinkEmailed: true });
    assert.equal(count(h, 'sendPaymentLinkEmail'), 1);
    assert.equal(h.errors.length, 1);
  });

  it('E5 the stored document has no undefined own property', async () => {
    const { h } = mismatchHarness('original@example.com');
    await handleVendorRegistration({ ...VALID_INPUT }, h.deps);
    const undefinedKeys = Object.entries(h.written[0].doc).filter(([, value]) => value === undefined);
    assert.deepEqual(undefinedKeys, []);
  });
});
