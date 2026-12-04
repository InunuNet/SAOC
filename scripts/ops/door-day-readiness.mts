/**
 * Door-day readiness (door plan F1). Read-only: reports, per active non-demo ticket type, which
 * door rule applies and the days it admits on, and fails while any type is unconfigured or has no
 * valid day.
 *
 * Usage:
 *   pnpm exec tsx scripts/ops/door-day-readiness.mts                       # public Sanity read
 *   pnpm exec tsx scripts/ops/door-day-readiness.mts --fixture <file.json> # offline, no network
 *     [--case R1]   pick a case by id when the fixture holds a `readiness` array (valid-days-vectors.json)
 *
 * Exit codes: 0 ready, 1 at least one blocking type (named on stderr), 2 usage or read failure.
 * Reads only public Sanity data; never opens an environment file or prints a credential.
 */

import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { doorDayReadiness, invalidExcludedDays, type DoorDayType } from '../../lib/door-day-readiness.ts';

const EXIT_OK = 0;
const EXIT_BLOCKING = 1;
const EXIT_USAGE = 2;
const SANITY_PROJECT_ID = process.env.NEXT_PUBLIC_SANITY_PROJECT_ID || '26yfbug4';
const SANITY_DATASET = process.env.NEXT_PUBLIC_SANITY_DATASET || 'production';
const SANITY_API_VERSION = 'v2025-01-01';
const TYPES_QUERY = `*[_type == "ticketType"]{
  "slug": slug.current, "active": active != false, demo, requiresDaySelection, excludedDays
}`;
const WINDOW_QUERY = '*[_type == "show" && active == true][0]{ startDate, endDate }';

interface Window {
  startDate: Date;
  endDate: Date;
}

function fail(message: string): never {
  process.stderr.write(`door-day-readiness: ${message}\n`);
  process.exit(EXIT_USAGE);
}

function toWindow(raw: { startDate?: unknown; endDate?: unknown } | null | undefined): Window | null {
  if (!raw || typeof raw.startDate !== 'string' || typeof raw.endDate !== 'string') return null;
  const startDate = new Date(raw.startDate);
  const endDate = new Date(raw.endDate);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return null;
  return { startDate, endDate };
}

async function sanityQuery<T>(query: string): Promise<T> {
  const url = `https://${SANITY_PROJECT_ID}.api.sanity.io/${SANITY_API_VERSION}/data/query/${SANITY_DATASET}?query=${encodeURIComponent(query)}`;
  const response = await fetch(url);
  if (!response.ok) fail(`Sanity read failed with HTTP ${response.status}`);
  const body = (await response.json()) as { result: T };
  return body.result;
}

function readFixture(file: string, caseId: string | undefined): { types: DoorDayType[]; window: Window | null } {
  // Fixture JSON is operator-supplied test data; the shape is checked field by field below.
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    window?: { startDate?: unknown; endDate?: unknown };
    readiness?: Array<{ id: string; types: DoorDayType[] }>;
    types?: DoorDayType[];
  };
  const chosen = doc.readiness ? doc.readiness.find((entry) => entry.id === (caseId ?? 'R1')) : doc;
  if (!chosen || !Array.isArray(chosen.types)) fail('fixture has no matching `types` array');
  return { types: chosen.types, window: toWindow(doc.window) };
}

async function readLive(): Promise<{ types: DoorDayType[]; window: Window | null }> {
  const types = await sanityQuery<DoorDayType[] | null>(TYPES_QUERY);
  const window = toWindow(await sanityQuery<{ startDate?: unknown; endDate?: unknown } | null>(WINDOW_QUERY));
  return { types: (types ?? []).filter((type) => typeof type.slug === 'string'), window };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { fixture: { type: 'string' }, case: { type: 'string' } } });
  const { types, window } = values.fixture ? readFixture(values.fixture, values.case) : await readLive();
  if (!window) fail('no usable show window');
  const report = doorDayReadiness(types, window);
  for (const row of report.rows) {
    process.stdout.write(`${row.slug}\t${row.rule}\t${row.validDays.join(',') || '(none)'}${row.perDay ? '\tonce per day' : ''}\n`);
  }
  const invalid = invalidExcludedDays(types, window);
  for (const entry of invalid) {
    process.stderr.write(`INVALID excludedDays on ${entry.slug}: ${entry.value} is not a show day (YYYY-MM-DD)\n`);
  }
  if (report.blocking.length > 0 || invalid.length > 0) {
    const names = [...new Set([...report.blocking, ...invalid.map((entry) => entry.slug)])];
    process.stderr.write(`NOT READY: ${names.join(', ')}\n`);
    process.exit(EXIT_BLOCKING);
  }
  process.stdout.write('READY\n');
  process.exit(EXIT_OK);
}

await main();
