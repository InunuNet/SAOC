// Round 2 section F, email tier. RUN LAST. Caps: 3 successful contact sends per site (SAOC: UI,
// members suggestion, short message; NOS: UI, escaping probe) and 2 sponsor enquiries.
// Admin notices land in E2E_ADMIN_REDIRECT; acknowledgements in the plus-address inbox.
import { expect, request } from '@playwright/test';

import { waitForAdminMail, waitForMail } from '../helpers';
import {
  contactBody,
  ensureResultsFile,
  ipHeaders,
  nosOrigin,
  plusAddress,
  postJson,
  runId,
  saocOrigin,
  sponsorBody,
  uiCase,
} from './r2-forms';

ensureResultsFile();

const ANY_SUBJECT = /./;

async function acknowledgement(to: string, needle: string): Promise<string> {
  const mail = await waitForMail(to, ANY_SUBJECT, needle);
  expect(mail.to.toLowerCase()).toContain(to.toLowerCase());
  return mail.text;
}

/** The HTML part of a mail's combined text, or '' when there is none. */
function htmlPart(text: string): string {
  const start = text.indexOf('<!DOCTYPE');
  return start === -1 ? '' : text.slice(start);
}

uiCase('F1-SAOC-MAIL-01', 'saoc contact UI: success page, acknowledgement and admin notice', async (page, context) => {
  await context.setExtraHTTPHeaders(ipHeaders('f1-mail-saoc-ui', runId()));
  const kind = `saocui${runId()}`;
  const email = plusAddress('saoc', 'contact-ui');
  await page.goto(`${saocOrigin()}/contact`);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await page.locator('#cf-name').fill(`E2E ${kind}`);
  await page.locator('#cf-email').fill(email);
  await page.locator('#cf-subject').fill(`E2E ${kind} subject`);
  await page.locator('#cf-message').fill(`E2E ${kind} message body for the launch test.`);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
  const ack = await acknowledgement(email, kind);
  expect(ack).toContain(`E2E ${kind}`);
  const admin = await waitForAdminMail(ANY_SUBJECT, `E2E ${kind} message body`);
  expect(admin.text).toContain(email);
}, {});

uiCase('F1-SAOC-MAIL-02', 'members suggestion form: sends through /api/contact with the fixed subject', async (page, context) => {
  await context.setExtraHTTPHeaders(ipHeaders('f1-mail-saoc-msf', runId()));
  const kind = `msf${runId()}`;
  const email = plusAddress('saoc', 'contact-msf');
  await page.goto(`${saocOrigin()}/members`);
  const form = page.locator('form:has(#msf-name)');
  await page.waitForLoadState('networkidle');
  await page.locator('#msf-name').fill(`E2E ${kind}`);
  await page.locator('#msf-email').fill(email);
  await page.locator('#msf-message').fill(`E2E ${kind} suggestion text for the launch test.`);
  const reply = page.waitForResponse((r) => r.url().endsWith('/api/contact') && r.request().method() === 'POST');
  await form.locator('button[type="submit"]').click();
  expect((await reply).status()).toBe(201);
  const admin = await waitForAdminMail(ANY_SUBJECT, `E2E ${kind} suggestion`);
  expect(admin.text).toContain('Members Portal suggestion');
});

uiCase('F1-SAOC-MAIL-03', 'saoc contact API: 1-character message is accepted (no server minimum)', async () => {
  const ctx = await request.newContext();
  try {
    const email = plusAddress('saoc', 'contact-short');
    const body = contactBody('saoc', 'short', { email, message: 'x' });
    const reply = await postJson(ctx, 'saoc', '/api/contact', body, 'f1-mail-saoc-short');
    // OBSERVATION: the client form requires 10 characters, the server accepts 1.
    expect(reply.status).toBe(201);
    return 'OBSERVATION: server has no message minimum (client requires 10)';
  } finally {
    await ctx.dispose();
  }
});

uiCase('F1-NOS-MAIL-01', 'nos contact UI: success page, acknowledgement and admin notice', async (page, context) => {
  await context.setExtraHTTPHeaders(ipHeaders('f1-mail-nos-ui', runId()));
  const kind = `nosui${runId()}`;
  const email = plusAddress('nos', 'contact-ui');
  await page.goto(`${nosOrigin()}/contact`);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await page.locator('#cf-name').fill(`E2E ${kind}`);
  await page.locator('#cf-email').fill(email);
  await page.locator('#cf-subject').fill(`E2E ${kind} subject`);
  await page.locator('#cf-message').fill(`E2E ${kind} message body for the launch test.`);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
  const ack = await acknowledgement(email, kind);
  expect(ack).toContain(`E2E ${kind}`);
  await waitForAdminMail(ANY_SUBJECT, `E2E ${kind} message body`);
});

uiCase('F1-NOS-MAIL-02', 'nos contact API: HTML in name and message is escaped in both emails', async () => {
  const ctx = await request.newContext();
  try {
    const kind = `nosesc${runId()}`;
    const email = plusAddress('nos', 'contact-esc');
    const body = contactBody('nos', 'esc', {
      email,
      name: `E2E ${kind} <b>bold</b>`,
      message: `E2E ${kind} <script>alert(1)</script> message body.`,
    });
    const reply = await postJson(ctx, 'nos', '/api/contact', body, 'f1-mail-nos-esc');
    expect(reply.status).toBe(201);
    const ack = await acknowledgement(email, kind);
    // The mail text holds the plain-text part (literal characters are correct there) followed
    // by the HTML part, which must carry the escaped form only.
    const ackHtml = htmlPart(ack);
    expect(ackHtml).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(ackHtml).not.toContain('<b>bold</b>');
    const admin = await waitForAdminMail(ANY_SUBJECT, kind);
    const adminHtml = htmlPart(admin.text);
    expect(adminHtml).not.toContain('<script>alert(1)</script>');
    expect(adminHtml).not.toContain('<b>bold</b>');
  } finally {
    await ctx.dispose();
  }
});

uiCase('F2-MAIL-01', 'saoc sponsor UI: success, acknowledgement and admin notice', async (page, context) => {
  await context.setExtraHTTPHeaders(ipHeaders('f2-mail-saoc-ui', runId()));
  const kind = `spui${runId()}`;
  const email = plusAddress('saoc', 'sponsor-ui');
  await page.goto(`${saocOrigin()}/sponsors`);
  await page.waitForLoadState('networkidle');
  await page.locator('#se-contactName').fill(`E2E ${kind}`);
  await page.locator('#se-organisation').fill(`E2E ${kind} Org`);
  await page.locator('#se-email').fill(email);
  await page.locator('#se-message').fill(`E2E ${kind} sponsorship enquiry message.`);
  await page.locator('#se-consent').check();
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
  const ack = await acknowledgement(email, kind);
  expect(ack).toContain('Sponsorship enquiry received');
  await waitForAdminMail(ANY_SUBJECT, `E2E ${kind} sponsorship enquiry`);
});

uiCase('F2-MAIL-02', 'nos sponsor API: enquiry from the NOS host is accepted and mailed', async () => {
  const ctx = await request.newContext();
  try {
    const kind = `spnos${runId()}`;
    const email = plusAddress('nos', 'sponsor-api');
    const body = sponsorBody('nos', {
      email,
      contactName: `E2E ${kind}`,
      message: `E2E ${kind} sponsorship enquiry message.`,
    });
    const reply = await postJson(ctx, 'nos', '/api/sponsors/enquire', body, 'f2-mail-nos-api');
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    const ack = await acknowledgement(email, kind);
    expect(ack).toContain('Sponsorship enquiry received');
    await waitForAdminMail(ANY_SUBJECT, `E2E ${kind} sponsorship enquiry`);
  } finally {
    await ctx.dispose();
  }
});
