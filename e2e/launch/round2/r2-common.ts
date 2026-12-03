// Shared helpers for launch test round 2 (tickets, vendors, forms). Owned by the tickets dev:
// ask for additions by message. Nothing here weakens the guards in e2e/launch/helpers.ts.
import fs from 'node:fs';
import path from 'node:path';

import { test, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';

import { installLocalOnlyGuard } from '../helpers';

export { apiCall, nosOrigin, saocOrigin, plusAddress, tag, runId } from '../helpers';

const RESULTS_ROOT = process.env.R2_RESULTS_ROOT ?? '/Users/vetus/ai/SAOC/.agent/memory/scratch';
const SYNTHETIC_IP_PREFIX = '10.203';
const OCTET_RANGE = 250;

/**
 * Deterministic synthetic client IP (10.203.x.y) for a test group name. The server reads
 * x-fah-client-ip first (lib/client-ip.ts:25), so each group gets its own rate-limit bucket.
 * Add `salt` (e.g. the run id) to get a fresh bucket for a rerun inside the same server life.
 */
export function syntheticIp(group: string, salt = ''): string {
  let hash = 2166136261;
  for (const ch of `${group}|${salt}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  const third = (hash % OCTET_RANGE) + 1;
  const fourth = ((hash >>> 8) % OCTET_RANGE) + 1;
  return `${SYNTHETIC_IP_PREFIX}.${third}.${fourth}`;
}

/** Headers object carrying the synthetic IP; spread into apiCall `headers`. */
export function ipHeaders(group: string, salt = ''): Record<string, string> {
  return { 'x-fah-client-ip': syntheticIp(group, salt) };
}

export interface CaseResult {
  id: string;
  verdict: 'PASS' | 'FAIL';
  note: string;
}

/** Appends a row to <RESULTS_ROOT>/round2-<area>-results.md as the case finishes. */
export function recordResult(area: string, result: CaseResult): void {
  const file = path.join(RESULTS_ROOT, `round2-${area}-results.md`);
  const note = result.note.replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 400);
  fs.appendFileSync(file, `| ${result.id} | ${result.verdict} | ${note} |\n`);
}

export interface TableCase<T> {
  id: string;
  title: string;
  input: T;
}

/**
 * Registers one Playwright test per table row. The verdict is written to the results file
 * whether the case passes or fails; a failure is rethrown unchanged (never retried or softened).
 * `run` receives the row and the Playwright test info.
 */
export function registerCases<T>(
  area: string,
  cases: ReadonlyArray<TableCase<T>>,
  run: (input: T, info: TestInfo, request: APIRequestContext) => Promise<string | void>,
): void {
  for (const row of cases) {
    test(`${row.id} ${row.title}`, async ({ context, request }, info) => {
      await installLocalOnlyGuard(context);
      try {
        const note = (await run(row.input, info, request)) ?? '';
        recordResult(area, { id: row.id, verdict: 'PASS', note: `${row.title} ${note}` });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordResult(area, { id: row.id, verdict: 'FAIL', note: `${row.title} :: ${message}` });
        throw error;
      }
    });
  }
}

const OZOW_STUB_HTML = '<!doctype html><title>ozow stub</title><h1>Ozow stub (test)</h1>';

/**
 * Like registerCases, but hands each case a Playwright `page`. A distinct synthetic IP header is
 * set per case, and every Ozow hand-off is answered locally by a stub page, so nothing here ever
 * reaches the real Ozow sandbox (only tier 3 does).
 */
export function registerBrowserCases<T>(
  area: string,
  cases: ReadonlyArray<TableCase<T>>,
  run: (input: T, page: Page, info: TestInfo) => Promise<string | void>,
): void {
  for (const row of cases) {
    test(`${row.id} ${row.title}`, async ({ context, page }, info) => {
      await installLocalOnlyGuard(context);
      await context.setExtraHTTPHeaders(ipHeaders(row.id, `${area}${process.env.E2E_RUN_ID ?? ''}`));
      await context.route(/^https:\/\/([^/]+\.)?ozow\.com\//, (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: OZOW_STUB_HTML }),
      );
      try {
        const note = (await run(row.input, page, info)) ?? '';
        recordResult(area, { id: row.id, verdict: 'PASS', note: `${row.title} ${note}` });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordResult(area, { id: row.id, verdict: 'FAIL', note: `${row.title} :: ${message}` });
        throw error;
      }
    });
  }
}
