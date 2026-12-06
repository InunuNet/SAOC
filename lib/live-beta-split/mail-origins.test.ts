import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createElement, type ComponentProps, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import EmailShell from '../../emails/_shared/EmailShell';
import { renderWithMailOrigins } from '../email';
import { sendConfirmationEmail } from '../confirmation-email';
import { mailOriginsFor } from '../mail-origins';
import { authoriseTicketPdfRequest } from '../ticket-pdf-access';
import { buildTicketPdfVisit } from '../ticket-pdf-data';
import { buildVendorRegistrationLink } from '../vendor-registration-link';
import { sendVendorPaymentConfirmationEmail } from '../vendor-payment-confirmation';
import { sendVendorRegistrationConfirmationEmail } from '../vendor-registration-confirmation';
import { buildVendorStandPaymentUrl } from '../vendor-stand-payment-url';

const ROOT = process.cwd();
// A typed value, so the shell's children are not passed inline to createElement.
const SHELL_PROPS: ComponentProps<typeof EmailShell> = { family: 'A', preview: 'x', children: 'body' };
const LIVE_HOSTS = ['saoc.co.za', 'nos.saoc.co.za'];
const BETA_HOSTS = ['beta.saoc.co.za', 'beta.nos.saoc.co.za'];

interface Sent {
  react: ReactElement;
}

function capture(): { sent: Sent[]; mailer: { send(m: Sent): Promise<void> } } {
  const sent: Sent[] = [];
  return {
    sent,
    mailer: {
      async send(message) {
        sent.push(message);
      },
    },
  };
}

/** Renders the way sendEmail does: inside the provider of the sending environment. */
function renderAs(env: 'live' | 'beta', message: Sent): string {
  return renderWithMailOrigins(env, () => renderToStaticMarkup(message.react));
}

function hostsIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1].toLowerCase());
}

/** A beta mail names no live host; a live mail names no beta host. */
function assertOnlyEnvHosts(text: string, env: 'live' | 'beta'): void {
  const own = env === 'live' ? LIVE_HOSTS : BETA_HOSTS;
  const other = env === 'live' ? BETA_HOSTS : LIVE_HOSTS;
  const hosts = hostsIn(text).filter((h) => h.endsWith('saoc.co.za'));
  assert.ok(hosts.length > 0, 'expected at least one SAOC host in the mail');
  for (const host of hosts) {
    assert.ok(own.includes(host), `${env} mail names ${host}`);
    assert.ok(!other.includes(host), `${env} mail names the other environment's ${host}`);
  }
}

const ORDER = {
  orderId: 'o1',
  buyerEmail: 'b@example.com',
  buyerName: 'Buyer One',
  positions: [{ bookingRef: 'BK-1', attendeeName: 'Buyer One', ticketType: 'day-visitor' }],
  recoveryToken: 'tok123',
};

for (const env of ['live', 'beta'] as const) {
  test(`ticket confirmation mail carries only ${env} hosts (recovery link and shell)`, async () => {
    const { sent, mailer } = capture();
    await sendConfirmationEmail(
      { env, ...ORDER },
      {
        mailer,
        generateQrPngBuffer: async () => Buffer.from('png'),
        loadVisit: async () => ({}) as never,
        loadTicketTypeTraits: async () => new Map(),
        buildTicketPdf: async () => new Uint8Array([1]),
        perTypeEmails: false,
      },
    );
    assertOnlyEnvHosts(renderAs(env, sent[0]), env);
  });

  test(`vendor payment confirmation carries only ${env} hosts`, async () => {
    const { sent, mailer } = capture();
    await sendVendorPaymentConfirmationEmail(
      {
        env,
        businessName: 'Biz',
        contactEmail: 'v@example.com',
        boothSize: 1,
        amount: 100,
        standOrderRef: 'VSO-1',
      },
      { mailer },
    );
    assertOnlyEnvHosts(renderAs(env, sent[0]), env);
  });

  test(`vendor registration confirmation photo link is ${env} only`, async () => {
    process.env.VENDOR_STAND_PAYMENT_TOKEN_SECRET = 'test-secret-test-secret-test-secret-123';
    const { sent, mailer } = capture();
    await sendVendorRegistrationConfirmationEmail(
      {
        env,
        businessName: 'Biz',
        contactPersonName: 'P',
        contactEmail: 'v@example.com',
        vendorSubmissionId: 'sub1',
      },
      { mailer },
    );
    assertOnlyEnvHosts(renderAs(env, sent[0]), env);
  });

  test(`vendor registration and stand payment links are ${env} only`, () => {
    const origins = mailOriginsFor(env);
    assertOnlyEnvHosts(buildVendorRegistrationLink('Biz', 'code', origins), env);
    assertOnlyEnvHosts(buildVendorStandPaymentUrl('tok', origins), env);
  });

  test(`ticket PDF visit prints the ${env} show host only`, () => {
    const visit = buildTicketPdfVisit(null, null, env);
    const own = env === 'live' ? LIVE_HOSTS : BETA_HOSTS;
    assert.ok(own.includes(visit.showUrl ?? ''), `showUrl ${visit.showUrl}`);
  });

  test(`email shell logos come from the ${env} origin`, () => {
    const html = renderAs(env, { react: createElement(EmailShell, SHELL_PROPS) });
    assertOnlyEnvHosts(html, env);
  });
}

test('a template rendered outside the provider throws instead of defaulting to live', () => {
  assert.throws(() =>
    renderToStaticMarkup(createElement(EmailShell, SHELL_PROPS)),
  );
});

test('no mail builder defaults to a build-time origin', () => {
  const files = [
    'lib/confirmation-email.ts',
    'lib/vendor-payment-confirmation.ts',
    'lib/vendor-registration-confirmation.ts',
    'lib/vendor-registration-link.ts',
    'lib/vendor-stand-payment-url.ts',
    'lib/vendor-stand-payment-notification.ts',
    'lib/tickets-notification.ts',
    'lib/ticket-pdf-data.ts',
    'emails/_shared/EmailShell.tsx',
    'app/api/vendors/apply/route.ts',
    'app/api/vendors/register/route.ts',
    'app/api/admin/vendors/[id]/review/route.ts',
    'app/api/admin/vendors/[id]/resend-payment-link/route.ts',
    'app/api/admin/vendors/[id]/resend-photo-link/route.ts',
    'app/api/admin/vendors/applications/[id]/review/route.ts',
    'app/api/admin/vendors/applications/[id]/reissue-code/route.ts',
  ];
  for (const file of files) {
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(source, /\b(nosUrl|saocUrl|nosOrigin|saocOrigin)\(/, file);
  }
});

test('ticket PDF origin follows the order, not the request: a live order stays live', async () => {
  const position = { bookingRef: 'BK-1' };
  for (const env of ['live', 'beta'] as const) {
    const result = await authoriseTicketPdfRequest(
      { ref: 'ORDER-REF', position: null },
      { getConfirmedOrder: async () => ({ reference: 'ORDER-REF', positions: [position], env }) },
    );
    assert.ok(result.ok);
    assert.equal(result.env, env);
  }
});

test('ticket PDF route takes its print origin from the order and never from the request env', () => {
  const source = readFileSync(path.join(ROOT, 'app/api/tickets/pdf/route.ts'), 'utf8');
  assert.match(source, /loadTicketPdfVisit\(access\.env\)/);
});
