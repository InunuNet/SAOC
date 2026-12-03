// Shared helpers for the launch E2E suite. Nothing here writes to a live service except through
// the local dev server under test. The inbox address comes ONLY from the E2E_INBOX env var.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  expect,
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';

import { BIO_MAX_CHARACTERS, BIO_MIN_WORDS } from '../../lib/vendor-bio';

import { decideRequest, isLocalHostname } from './network-policy';

const ANY_URL = '**' + '/*';
const execFileAsync = promisify(execFile);

export const LOCAL_ONLY_MESSAGE =
  'The launch E2E suite only runs against localhost or *.localhost origins.';
const DEFAULT_SAOC_ORIGIN = 'http://localhost:3002';
const DEFAULT_NOS_ORIGIN = 'http://nos.localhost:3002';
const RUN_ID_PATTERN = /^e2e[a-z0-9]{6,20}$/i;
const GMAIL_POLL_INTERVAL_MS = 5_000;
const GMAIL_POLL_TIMEOUT_MS = 120_000;
const GWS_MAX_BUFFER = 20 * 1024 * 1024;
export const OUT_ROOT = path.resolve(process.cwd(), '.tmp', 'sandbox', 'e2e-launch');
export const ADMIN_STATE_FILE = path.join(OUT_ROOT, 'admin-state.json');

export { isLocalHostname };

export function saocOrigin(): string {
  return process.env.E2E_SAOC_ORIGIN ?? DEFAULT_SAOC_ORIGIN;
}

export function nosOrigin(): string {
  return process.env.E2E_NOS_ORIGIN ?? DEFAULT_NOS_ORIGIN;
}

export function runId(): string {
  const id = process.env.E2E_RUN_ID ?? '';
  if (!RUN_ID_PATTERN.test(id)) throw new Error('E2E_RUN_ID must be e2e followed by 6-20 letters or digits.');
  return id;
}

/** Display tag put in every name, company and message body: "E2E l1203a <label>". */
export function tag(label: string): string {
  return `E2E ${runId()} ${label}`;
}

/** Plus-address in the operator's own inbox: local+<site>-<kind>-<run>@domain. */
export function plusAddress(site: 'saoc' | 'nos', kind: string, suffix = ''): string {
  const inbox = process.env.E2E_INBOX ?? '';
  const at = inbox.lastIndexOf('@');
  if (at < 1) throw new Error('E2E_INBOX must be set to the inbox that receives test mail.');
  const extra = suffix ? `-${suffix}` : '';
  return `${inbox.slice(0, at)}+${site}-${kind}-${runId()}${extra}${inbox.slice(at)}`;
}

export function runDir(): string {
  const dir = path.join(OUT_ROOT, runId());
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Appends a message id to the run's mail log so the purge step can list it. */
export function recordMessage(id: string, subject: string): void {
  fs.appendFileSync(path.join(runDir(), 'messages.jsonl'), `${JSON.stringify({ id, subject })}\n`);
}

export async function adminContext(browser: Browser): Promise<BrowserContext> {
  if (!fs.existsSync(ADMIN_STATE_FILE)) {
    throw new Error(`Admin state missing. Sign in once and save it to ${ADMIN_STATE_FILE}.`);
  }
  const context = await browser.newContext({ storageState: ADMIN_STATE_FILE });
  await installLocalOnlyGuard(context);
  return context;
}

type ApiOptions = NonNullable<Parameters<APIRequestContext['get']>[1]>;

/**
 * The ONLY way e2e/launch code may call an APIRequestContext (context.route does not intercept
 * it). Refuses a non-local URL and never follows redirects: a 3xx is a result to assert on.
 */
export async function apiCall(
  request: APIRequestContext,
  method: 'GET' | 'POST',
  url: string,
  options: ApiOptions = {},
): Promise<APIResponse> {
  const { hostname } = new URL(url);
  if (!isLocalHostname(hostname)) throw new Error(`${LOCAL_ONLY_MESSAGE} Refusing API call to "${hostname}".`);
  // A browser always sends Origin on a POST; the admin cross-site guard refuses one without it.
  const headers = method === 'POST' ? { origin: new URL(url).origin, ...options.headers } : options.headers;
  return request.fetch(url, { ...options, headers, method, maxRedirects: 0 });
}

/**
 * Fail-closed browser network guard (policy in network-policy.ts). context.route does not
 * intercept APIRequestContext; those calls go through apiCall(). Every abort is logged so the
 * first live run shows which host, if any, needs adding to the allowlist.
 */
export async function installLocalOnlyGuard(context: BrowserContext): Promise<void> {
  await context.route(ANY_URL, async (route) => {
    const request = route.request();
    const verdict = decideRequest(request.url(), request.method(), request.resourceType());
    if (verdict === 'allow') return route.fallback();
    console.warn(`[e2e-guard] aborted ${request.method()} ${request.resourceType()} ${request.url()}`);
    return route.abort('blockedbyclient');
  });
}

// ---- Gmail (read-only, through the gws CLI) ----------------------------------------------

interface GmailPart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

export interface MailMessage {
  id: string;
  subject: string;
  from: string;
  to: string;
  text: string;
  attachmentNames: string[];
}

async function gws(args: string[]): Promise<unknown> {
  const { stdout } = await execFileAsync('gws', args, { maxBuffer: GWS_MAX_BUFFER });
  return JSON.parse(stdout) as unknown;
}

function walkParts(part: GmailPart, into: GmailPart[]): void {
  into.push(part);
  part.parts?.forEach((child) => walkParts(child, into));
}

function decodeBody(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

async function readMessage(id: string): Promise<MailMessage> {
  const raw = (await gws([
    'gmail', 'users', 'messages', 'get', '--params', JSON.stringify({ userId: 'me', id, format: 'full' }),
  ])) as { payload: GmailPart & { headers?: Array<{ name: string; value: string }> } };
  const header = (name: string): string =>
    raw.payload.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
  const parts: GmailPart[] = [];
  walkParts(raw.payload, parts);
  const text = parts
    .filter((p) => (p.mimeType === 'text/plain' || p.mimeType === 'text/html') && p.body?.data)
    .map((p) => decodeBody(p.body?.data ?? ''))
    .join('\n');
  return {
    id,
    subject: header('subject'),
    from: header('from'),
    to: header('to'),
    text,
    attachmentNames: parts.map((p) => p.filename ?? '').filter(Boolean),
  };
}

/**
 * Polls the inbox (read-only) for mail to a plus-address whose subject matches. Records the id.
 * Never trashes or modifies anything.
 */
export async function waitForMail(
  to: string,
  subject: RegExp,
  mustContain: string | null = null,
): Promise<MailMessage> {
  const deadline = Date.now() + GMAIL_POLL_TIMEOUT_MS;
  const query = `to:${to} newer_than:1h`;
  while (Date.now() < deadline) {
    const listed = (await gws([
      'gmail', 'users', 'messages', 'list', '--params', JSON.stringify({ userId: 'me', q: query }),
    ])) as { messages?: Array<{ id: string }> };
    for (const { id } of listed.messages ?? []) {
      const message = await readMessage(id);
      const haystack = `${message.subject}\n${message.text}`.toLowerCase();
      const needleFound = !mustContain || haystack.includes(mustContain.toLowerCase());
      if (subject.test(message.subject) && needleFound) {
        recordMessage(message.id, message.subject);
        return message;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, GMAIL_POLL_INTERVAL_MS));
  }
  throw new Error(`No mail to ${to} matching ${subject} within ${GMAIL_POLL_TIMEOUT_MS} ms.`);
}

/**
 * Admin notices never reach the plus-addresses: the server redirects them to
 * ADMIN_NOTICE_TEST_REDIRECT. E2E_ADMIN_REDIRECT must hold that same value. The needle (the run
 * id by default, or a buyer address) must appear in the subject or body.
 */
export async function waitForAdminMail(subject: RegExp, needle: string = runId()): Promise<MailMessage> {
  const redirect = process.env.E2E_ADMIN_REDIRECT ?? '';
  if (!redirect) throw new Error('E2E_ADMIN_REDIRECT must equal the server ADMIN_NOTICE_TEST_REDIRECT.');
  return waitForMail(redirect, subject, needle);
}

/** Fails unless a link taken from an email points at a local host; returns it unchanged. */
export function requireLocalLink(link: string): string {
  const { hostname } = new URL(link);
  if (!isLocalHostname(hostname)) throw new Error(`${LOCAL_ONLY_MESSAGE} Email link host "${hostname}".`);
  return link;
}

// ---- Page helpers -------------------------------------------------------------------------

export async function fillIfPresent(page: Page, selector: string, value: string): Promise<void> {
  const field = page.locator(selector);
  if ((await field.count()) > 0) await field.first().fill(value);
}

export async function expectOk(page: Page, url: string): Promise<void> {
  const response = await page.goto(url);
  expect(response?.status(), url).toBe(200);
}

/** Opens each attendee's society multi-select and ticks its first option (the field is required). */
async function chooseSocieties(page: Page): Promise<void> {
  const dropdowns = page.locator('button[id$="-societies"]:visible');
  for (let index = 0; index < (await dropdowns.count()); index += 1) {
    const trigger = dropdowns.nth(index);
    await trigger.click();
    await page.locator('[role="group"] input[type="checkbox"]:visible').first().check();
    await trigger.click();
  }
}

const SKIPPED_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'file', 'image', 'reset']);

/**
 * Best-effort filler for long forms whose fields are not individually named here. Fills every
 * visible, empty, enabled text-like input, picks the first real option of an empty select,
 * chooses the first radio of each group and ticks every unchecked required checkbox.
 * Email fields get `email`, other text fields get the run tag.
 */
export async function fillVisibleFields(page: Page, email: string, label: string): Promise<void> {
  const text = tag(label);
  await chooseSocieties(page);
  const inputs = page.locator('form input:visible:not([disabled]):not([readonly])');
  const count = await inputs.count();
  const seenRadioGroups = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const input = inputs.nth(index);
    const type = (await input.getAttribute('type')) ?? 'text';
    if (SKIPPED_INPUT_TYPES.has(type)) continue;
    if (type === 'radio') {
      const group = (await input.getAttribute('name')) ?? String(index);
      if (!seenRadioGroups.has(group)) {
        seenRadioGroups.add(group);
        await input.check({ force: true });
      }
    } else if (type === 'checkbox') {
      if ((await input.getAttribute('required')) !== null && !(await input.isChecked())) {
        await input.check({ force: true });
      }
    } else if ((await input.inputValue()) === '') {
      const value =
        type === 'email' ? email : type === 'tel' ? '0821234567' : type === 'number' ? '1' : text;
      await input.fill(value);
    }
  }
  const selects = page.locator('form select:visible:not([disabled])');
  for (let index = 0; index < (await selects.count()); index += 1) {
    const select = selects.nth(index);
    if ((await select.inputValue()) === '') await select.selectOption({ index: 1 });
  }
  const areas = page.locator('form textarea:visible:not([disabled])');
  for (let index = 0; index < (await areas.count()); index += 1) {
    if ((await areas.nth(index).inputValue()) === '') await areas.nth(index).fill(text);
  }
}

const VENDOR_PHONE_NATIONAL = '821234567';
const VENDOR_EMERGENCY_PHONE_NATIONAL = '831234567';
const VENDOR_FORM_TIMEOUT_MS = 15_000;
const VENDOR_SUBMIT_ERROR_TIMEOUT_MS = 10_000;

async function chooseRadio(
  form: Locator,
  group: string | RegExp,
  option: string | RegExp,
): Promise<void> {
  await form.getByRole('group', { name: group }).getByRole('radio', { name: option }).check();
}

/** Fills one text input and asserts it kept the value, so a reset names the field at once. */
async function fillChecked(input: Locator, value: string, label: string): Promise<void> {
  await input.fill(value);
  await expect(input, `${label} kept its value`).toHaveValue(value);
}

/** Phone inputs may format the number with spaces, so compare the digits only. */
async function fillPhoneChecked(input: Locator, national: string, label: string): Promise<void> {
  await input.fill(national);
  const spaced = new RegExp(`^\\s*${national.split('').join('\\s*')}\\s*$`);
  await expect(input, `${label} kept its value`).toHaveValue(spaced);
}

/**
 * Fills the full vendor registration form field by field, after the code step's Continue.
 * The verify step ends in window.location.reload(), so the server-rendered form is visible before
 * React hydrates; anything typed then is reset. The submit button stays disabled until hydration,
 * so waiting for it to be enabled is the hydration gate. Every fill is scoped to the form and
 * checked with toHaveValue. Values satisfy lib/vendor-submissions.ts: phones are SA mobiles typed
 * as the national number (the country picker already reads +27), the category is the first
 * checkbox, every radio group is answered and the terms are accepted. The run tag is in the
 * contact name for the admin lookup.
 */
export async function fillVendorRegistration(page: Page, email: string, runTag: string): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Contact & business details' })).toBeVisible({
    timeout: VENDOR_FORM_TIMEOUT_MS,
  });
  await page.waitForLoadState('networkidle');
  const form = page.locator('main form');
  await expect(
    form.getByRole('button', { name: /submit registration/i }),
    'form hydrated (submit enabled)',
  ).toBeEnabled({ timeout: VENDOR_FORM_TIMEOUT_MS });

  const business = form.getByLabel('Vendor / business name', { exact: true });
  if ((await business.inputValue()) === '') {
    await fillChecked(business, tag(`${runTag} Vendor Co`), 'Vendor / business name');
  }
  await chooseRadio(form, 'Business entity type', 'Company');
  await chooseRadio(form, 'VAT Vendor', 'No');
  await fillChecked(
    form.getByLabel('Physical business address', { exact: true }),
    '1 Test Street, Stellenbosch, 7600',
    'Physical business address',
  );
  await form.getByLabel('Postal address same as physical address').check();
  await fillChecked(
    form.getByLabel('Contact person full name', { exact: true }),
    tag(`${runTag} Contact`),
    'Contact person full name',
  );
  await fillChecked(form.getByLabel('Monitored email address', { exact: true }), email, 'Monitored email address');
  await fillPhoneChecked(
    form.getByLabel('Cell phone contact number', { exact: true }),
    VENDOR_PHONE_NATIONAL,
    'Cell phone contact number',
  );
  await fillChecked(
    form.getByLabel('Emergency contact full name', { exact: true }),
    tag(`${runTag} Emergency`),
    'Emergency contact full name',
  );
  await fillPhoneChecked(
    form.getByLabel('Emergency contact cell phone number', { exact: true }),
    VENDOR_EMERGENCY_PHONE_NATIONAL,
    'Emergency contact cell phone number',
  );

  await form.getByRole('group', { name: /Vendor category/ }).getByRole('checkbox').first().check();
  await fillChecked(
    form.getByLabel(/Brief description of products/),
    tag(`${runTag} orchids and growing supplies`),
    'Brief description of products',
  );
  await chooseRadio(form, /CITES-listed/, 'No');

  await form.getByRole('group', { name: 'Booth size required' }).getByRole('radio').first().check();
  await chooseRadio(form, /Booth position/, 'No preference');
  await chooseRadio(form, 'Adjacent booth requested?', 'No');
  await chooseRadio(form, 'Power required?', 'No');
  await chooseRadio(form, 'Water access required?', 'No');
  await chooseRadio(form, /Wastewater/, 'No');
  await form.getByRole('checkbox', { name: /can be left in your booth overnight/ }).check();
  await form.getByRole('group', { name: /Waste generated/ }).getByRole('checkbox').first().check();

  const bio = Array(BIO_MIN_WORDS).fill('orchid').join(' ');
  expect(bio.length, 'vendor bio within the character cap').toBeLessThanOrEqual(BIO_MAX_CHARACTERS);
  await fillChecked(form.getByLabel(/Short vendor bio/), bio, 'Short vendor bio');
  await form.getByRole('group', { name: 'Marketing permission' }).getByRole('radio').first().check();
  await form
    .getByRole('group', { name: /On-site payment methods/ })
    .getByRole('checkbox')
    .first()
    .check();

  await form
    .getByRole('checkbox', { name: /I confirm I have read and agree to the Vendor Terms/ })
    .check();
  await fillChecked(
    form.getByLabel('Full name (signature)', { exact: true }),
    tag(`${runTag} Contact`),
    'Full name (signature)',
  );
}

/** Fails fast when the form's error summary shows after a submit click, listing the errors. */
export async function expectNoVendorFormErrors(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  const summary = page
    .getByRole('alert')
    .filter({ hasText: /check the highlighted fields|is required/i });
  try {
    await expect(summary).toBeHidden({ timeout: VENDOR_SUBMIT_ERROR_TIMEOUT_MS });
  } catch (error) {
    const text = (await summary.first().innerText()).replace(/\s+/g, ' ');
    throw new Error(`Vendor form error summary: ${text}`, { cause: error });
  }
}

const STAND_PAY_BUTTON_NAME = 'Pay Now';
const STAND_SIZE_LABEL = /^Single Booth/;
const REACT_PROPS_PREFIX = '__reactProps';

/**
 * Picks the single-booth stand size and clicks "Pay Now" on the vendor stand-payment form, only
 * once React has hydrated. The form has no method, and the button is not disabled before
 * hydration, so an early click does a native GET that drops ?token= from the URL. A hydrated
 * element carries a __reactProps key, which is the gate.
 */
export async function payStandWhenHydrated(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  const form = page.locator('main form');
  const button = form.getByRole('button', { name: STAND_PAY_BUTTON_NAME, exact: true });
  await expect(button).toBeEnabled();
  await button.evaluate(
    (element, prefix) =>
      new Promise<void>((resolve) => {
        const check = (): void => {
          if (Object.keys(element).some((key) => key.startsWith(prefix))) resolve();
          else setTimeout(check, 100);
        };
        check();
      }),
    REACT_PROPS_PREFIX,
  );
  const size = form.getByRole('radio', { name: STAND_SIZE_LABEL });
  await size.check();
  await expect(size).toBeChecked();
  await button.click();
}
