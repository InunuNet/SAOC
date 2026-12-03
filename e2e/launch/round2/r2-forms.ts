// Helpers for launch round 2, section F (public forms). Builds on r2-common.ts and never
// weakens the guards in ../helpers.ts: every HTTP call goes through apiCall.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  test,
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test';

import { installLocalOnlyGuard } from '../helpers';
import { apiCall, ipHeaders, nosOrigin, plusAddress, recordResult, runId, saocOrigin } from './r2-common';

export { apiCall, ipHeaders, nosOrigin, plusAddress, runId, saocOrigin };

const execFileAsync = promisify(execFile);
const RESULTS_FILE = '/Users/vetus/ai/SAOC/.agent/memory/scratch/round2-forms-results.md';
const TOKEN_SCRIPT = path.resolve(__dirname, 'r2-forms-token.mts');
const TOKEN_TIMEOUT_MS = 90_000;
export const RATE_LIMIT_MAX = 5;
export const HTTP_TOO_MANY = 429;

export type Site = 'saoc' | 'nos';

export function originFor(site: Site): string {
  return site === 'nos' ? nosOrigin() : saocOrigin();
}

/** Creates the results file with its header once; later calls leave it untouched. */
export function ensureResultsFile(): void {
  if (fs.existsSync(RESULTS_FILE)) return;
  fs.writeFileSync(
    RESULTS_FILE,
    '# Round 2 section F (forms) results\n\n| Test id | Verdict | Note |\n|---|---|---|\n',
  );
}

export interface JsonReply {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

async function toReply(response: APIResponse): Promise<JsonReply> {
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { _raw: text.slice(0, 200) };
  }
  return { status: response.status(), body, headers: response.headers() };
}

/** POST JSON to a form endpoint on a site, with a synthetic client IP so buckets stay apart. */
export async function postJson(
  request: APIRequestContext,
  site: Site,
  route: string,
  data: unknown,
  group: string,
  extraHeaders: Record<string, string> = {},
): Promise<JsonReply> {
  const response = await apiCall(request, 'POST', `${originFor(site)}${route}`, {
    data,
    headers: { ...ipHeaders(group, runId()), ...extraHeaders },
  });
  return toReply(response);
}

/** POST a raw string body (malformed JSON, oversize, form-encoded). */
export async function postRaw(
  request: APIRequestContext,
  site: Site,
  route: string,
  raw: string,
  contentType: string,
  group: string,
): Promise<JsonReply> {
  const response = await apiCall(request, 'POST', `${originFor(site)}${route}`, {
    data: raw,
    headers: { ...ipHeaders(group, runId()), 'content-type': contentType },
  });
  return toReply(response);
}

export async function getJson(
  request: APIRequestContext,
  site: Site,
  route: string,
  headers: Record<string, string> = {},
): Promise<JsonReply> {
  return toReply(await apiCall(request, 'GET', `${originFor(site)}${route}`, { headers }));
}

/** Valid contact body; every value carries the run tag so the purge manifest finds it. */
export function contactBody(site: Site, kind: string, overrides: Record<string, unknown> = {}) {
  return {
    name: `E2E ${runId()} ${kind}`,
    email: plusAddress(site, `contact-${kind}`),
    subject: `E2E ${runId()} ${kind}`,
    message: `E2E ${runId()} ${kind} message body for the launch test.`,
    ...overrides,
  };
}

export function sponsorBody(kind: string, overrides: Record<string, unknown> = {}) {
  return {
    contactName: `E2E ${runId()} ${kind}`,
    organisation: `E2E ${runId()} ${kind} Org`,
    email: plusAddress('saoc', `sponsor-${kind}`),
    phone: '+27821234567',
    website: 'https://example.com',
    level: 'gold',
    message: `E2E ${runId()} ${kind} sponsorship enquiry message.`,
    consent: true,
    ...overrides,
  };
}

/** Fresh newsletter address per case: local+<site>-news-<kind>-<run>@domain. */
export function newsletterEmail(site: Site, kind: string): string {
  return plusAddress(site, `news-${kind}`);
}

/** Console errors and failed requests seen on a page, minus the harness's own guard aborts. */
export interface PageNoise {
  consoleErrors: string[];
  failedRequests: string[];
  pageErrors: string[];
}

export function watchPageNoise(page: Page): PageNoise {
  const noise: PageNoise = { consoleErrors: [], failedRequests: [], pageErrors: [] };
  page.on('console', (message) => {
    if (message.type() === 'error') noise.consoleErrors.push(message.text().slice(0, 300));
  });
  page.on('pageerror', (error) => noise.pageErrors.push(error.message.slice(0, 300)));
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? '';
    if (!reason.includes('BLOCKED_BY_CLIENT')) {
      noise.failedRequests.push(`${request.method()} ${request.url()} ${reason}`.slice(0, 300));
    }
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      noise.failedRequests.push(`${response.status()} ${response.request().method()} ${response.url()}`.slice(0, 300));
    }
  });
  return noise;
}

/** One browser case: guarded context, a page, and a verdict row written either way. */
export function uiCase(
  id: string,
  title: string,
  run: (page: Page, context: BrowserContext) => Promise<string | void>,
  contextOptions: BrowserContextOptions = {},
): void {
  test(`${id} ${title}`, async ({ browser }) => {
    const context = await browser.newContext(contextOptions);
    await installLocalOnlyGuard(context);
    const page = await context.newPage();
    try {
      const note = (await run(page, context)) ?? '';
      recordResult('forms', { id, verdict: 'PASS', note: `${title} ${note}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordResult('forms', { id, verdict: 'FAIL', note: `${title} :: ${message}` });
      throw error;
    } finally {
      await context.close();
    }
  });
}

/**
 * Reads ONLY the unsubscribe token of one test subscriber through a tsx script (a Firestore
 * read with the Admin SDK). The token is returned to the caller and never logged.
 */
export async function readSubscriberToken(email: string): Promise<string> {
  const { stdout } = await execFileAsync('pnpm', ['exec', 'tsx', TOKEN_SCRIPT, email], {
    cwd: path.resolve(__dirname, '../../..'),
    timeout: TOKEN_TIMEOUT_MS,
  });
  const token = stdout.trim().split('\n').pop() ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('token script did not return a token');
  return token;
}

/** Reads the subscriber status/topics (never the token or email) for assertions. */
export async function readSubscriberState(email: string): Promise<{ status: string; topics: string[] }> {
  const { stdout } = await execFileAsync('pnpm', ['exec', 'tsx', TOKEN_SCRIPT, email, '--state'], {
    cwd: path.resolve(__dirname, '../../..'),
    timeout: TOKEN_TIMEOUT_MS,
  });
  return JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as { status: string; topics: string[] };
}
