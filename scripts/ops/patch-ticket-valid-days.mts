/**
 * Sets `excludedDays` on the ten ticket types that need an explicit valid-days rule (door plan
 * F1, decision QV1: Speakers Partner is valid Fri 24 and Sat 25 Sept 2027 only). Run it BEFORE
 * the F1 door code deploys: the door no longer carries a weekend-pass slug list, so a type left
 * without `excludedDays` falls back to "once, any show day".
 *
 * Usage:
 *   pnpm exec tsx scripts/ops/patch-ticket-valid-days.mts           # dry run: before/after, writes nothing
 *   SANITY_API_TOKEN=... pnpm exec tsx scripts/ops/patch-ticket-valid-days.mts --apply
 *
 * The dry run needs no token (public read of published documents; with a token in the
 * environment drafts are listed too). --apply requires SANITY_API_TOKEN in the environment,
 * saves the before-state to .agent/memory/scratch/ first, then patches every matching published
 * and draft document with `ifRevisionID`, so a document edited since the read is refused, not
 * overwritten. Never reads an environment file; never prints the token.
 *
 * Exit codes: 0 ok, 1 a patch was refused or failed, 2 usage / read failure / missing token.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const EXIT_OK = 0;
const EXIT_PATCH_FAILED = 1;
const EXIT_USAGE = 2;
const SANITY_PROJECT_ID = process.env.NEXT_PUBLIC_SANITY_PROJECT_ID || '26yfbug4';
const SANITY_DATASET = process.env.NEXT_PUBLIC_SANITY_DATASET || 'production';
const SANITY_API_VERSION = 'v2025-01-01';
const SCRATCH_DIR = '.agent/memory/scratch';
const BASE = `https://${SANITY_PROJECT_ID}.api.sanity.io/${SANITY_API_VERSION}/data`;

/** Days a type is NOT valid on (show: Thu 23 to Sun 26 Sept 2027). Source: valid-days-vectors.json `table`. */
const FRI_SAT_SUN = ['2027-09-24', '2027-09-25', '2027-09-26'];
const EXCLUDED_DAYS_BY_SLUG: Readonly<Record<string, readonly string[]>> = {
  vip: FRI_SAT_SUN,
  'sunset-cocktails-single': FRI_SAT_SUN,
  'sunset-cocktails-couple': FRI_SAT_SUN,
  'saoc-symposium': ['2027-09-23', '2027-09-25', '2027-09-26'],
  'wosa-conference': ['2027-09-23', '2027-09-24', '2027-09-26'],
  'speakers-partner': ['2027-09-23', '2027-09-26'],
  'weekend-pass': ['2027-09-23'],
  'weekend-pass-early-bird': ['2027-09-23'],
  'day-visitor': ['2027-09-23'],
  'early-bird': ['2027-09-23'],
};

interface TicketTypeDoc {
  _id: string;
  _rev: string;
  slug: string | null;
  excludedDays: unknown;
}

function fail(message: string, code: number): never {
  process.stderr.write(`patch-ticket-valid-days: ${message}\n`);
  process.exit(code);
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function readDocs(token: string | undefined): Promise<TicketTypeDoc[]> {
  const query = '*[_type == "ticketType" && slug.current in $slugs]{_id, _rev, "slug": slug.current, excludedDays}';
  const params = `$slugs=${encodeURIComponent(JSON.stringify(Object.keys(EXCLUDED_DAYS_BY_SLUG)))}`;
  const perspective = token ? '&perspective=raw' : '';
  const url = `${BASE}/query/${SANITY_DATASET}?query=${encodeURIComponent(query)}&${params}${perspective}`;
  const response = await fetch(url, { headers: authHeaders(token) });
  if (!response.ok) fail(`Sanity read failed with HTTP ${response.status}`, EXIT_USAGE);
  const body = (await response.json()) as { result: TicketTypeDoc[] | null };
  return body.result ?? [];
}

function describe(doc: TicketTypeDoc): string {
  const kind = doc._id.startsWith('drafts.') ? 'draft' : 'published';
  const before = Array.isArray(doc.excludedDays) ? JSON.stringify(doc.excludedDays) : 'unset';
  const after = JSON.stringify(EXCLUDED_DAYS_BY_SLUG[doc.slug ?? ''] ?? []);
  return `${doc.slug}\t${kind}\t${before} -> ${after}`;
}

function saveBeforeState(docs: TicketTypeDoc[]): string {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  const file = path.join(SCRATCH_DIR, `ticket-valid-days-before-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(docs, null, 2));
  return file;
}

async function patchOne(doc: TicketTypeDoc, token: string): Promise<boolean> {
  const mutations = [
    {
      patch: {
        id: doc._id,
        ifRevisionID: doc._rev,
        set: { excludedDays: EXCLUDED_DAYS_BY_SLUG[doc.slug ?? ''] },
      },
    },
  ];
  const response = await fetch(`${BASE}/mutate/${SANITY_DATASET}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify({ mutations }),
  });
  if (!response.ok) process.stderr.write(`refused ${doc._id}: HTTP ${response.status}\n`);
  return response.ok;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } } });
  const token = process.env.SANITY_API_TOKEN || undefined;
  if (values.apply && !token) fail('--apply needs SANITY_API_TOKEN in the environment', EXIT_USAGE);

  const docs = (await readDocs(token)).filter((doc) => doc.slug !== null && doc.slug in EXCLUDED_DAYS_BY_SLUG);
  const found = new Set(docs.map((doc) => doc.slug));
  for (const doc of docs.sort((a, b) => (a.slug ?? '').localeCompare(b.slug ?? '') || a._id.localeCompare(b._id))) {
    process.stdout.write(`${describe(doc)}\n`);
  }
  for (const slug of Object.keys(EXCLUDED_DAYS_BY_SLUG)) {
    if (!found.has(slug)) process.stdout.write(`${slug}\tMISSING\tno ticketType document found\n`);
  }
  if (!values.apply) {
    process.stdout.write('dry run: nothing written\n');
    process.exit(EXIT_OK);
  }

  process.stdout.write(`before-state saved to ${saveBeforeState(docs)}\n`);
  let failed = 0;
  for (const doc of docs) {
    if (!(await patchOne(doc, token as string))) failed += 1; // token proven present by the --apply check above
  }
  process.stdout.write(`applied ${docs.length - failed} of ${docs.length}\n`);
  process.exit(failed > 0 ? EXIT_PATCH_FAILED : EXIT_OK);
}

await main();
