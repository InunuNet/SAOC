/**
 * Writes `doorKey` on every ticket of the show that should be on a door phone and has none yet (or one made with an older salt or iteration count)
 * (door plan F4). The manifest route does the same lazily on its first call; run this once
 * before doors open so the first phone sync is not slow and the keys exist for the offline
 * upload (F5). Safe to run twice: a ticket that already holds a valid key is skipped.
 *
 * Usage:
 *   pnpm exec tsx scripts/ops/backfill-door-keys.mts --env live|beta            # dry run: counts, writes nothing
 *   pnpm exec tsx scripts/ops/backfill-door-keys.mts --env live|beta --apply    # LIVE Firestore write
 *
 * --env is required, with no default: it names the door the keys are for (a live door lists only live
 * tickets, a beta door only test tickets), the same rule as doorIsLiveMode.
 *
 * The dry run reads `tickets` for the show and `doorConfig/{showId}` and prints counts; it
 * derives no key. --apply creates `doorConfig/{showId}` when absent (random salt, 10,000
 * iterations) and writes only the `doorKey` and `doorKeyParams` fields. Credentials come from .env.local through
 * dotenv, as scripts/admin-revoke.ts does; nothing is printed except counts.
 *
 * Exit codes: 0 ok, 1 write failed, 2 usage or read failure.
 */

import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { config } from 'dotenv';
import { getFirestore } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { entriesWithKeys } from '@/lib/door-offline/manifest-build';
import { toManifestEntry } from '@/lib/door-offline/manifest-entry';
import { createFirestoreManifestStore } from '@/lib/door-offline/manifest-store';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { doorIsLiveMode } from '@/lib/deploy-env';

const EXIT_OK = 0;
const EXIT_WRITE_FAILED = 1;
const EXIT_USAGE = 2;
const ENV_FILE = '.env.local';
const PLACEHOLDER_KEY = '0'.repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;
const ENV_CHOICES = ['live', 'beta'] as const;

function fail(message: string, code: number): never {
  process.stderr.write(`backfill-door-keys: ${message}\n`);
  process.exit(code);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { apply: { type: 'boolean', default: false }, env: { type: 'string' } },
    strict: true,
  });
  const env = ENV_CHOICES.find((choice) => choice === values.env);
  if (env === undefined) fail('--env live|beta is required (no default)', EXIT_USAGE);
  if (fs.existsSync(ENV_FILE)) config({ path: ENV_FILE, quiet: true });

  const store = createFirestoreManifestStore();
  const showId = NATIONAL_SHOW_ID;
  const liveMode = doorIsLiveMode(env);
  const read = await store.readAll(showId).catch((error: unknown) =>
    fail(`reading tickets failed (${error instanceof Error ? error.name : 'unknown error'})`, EXIT_USAGE)
  );

  const configDoc = await getFirestore(initAdmin()).collection('doorConfig').doc(showId).get();
  const existing = configDoc.data();
  const currentParams =
    typeof existing?.['salt'] === 'string' && typeof existing?.['iterations'] === 'number'
      ? `${existing['iterations']}:${existing['salt']}`
      : null;
  const missing = read.tickets.filter(
    (ticket) =>
      !(
        typeof ticket.data.doorKey === 'string' &&
        HEX64.test(ticket.data.doorKey) &&
        ticket.data.doorKeyParams === currentParams
      ) && toManifestEntry(ticket.data, PLACEHOLDER_KEY, { showId, liveMode }) !== null
  );
  process.stdout.write(
    `show ${showId}: ${read.tickets.length} tickets read, ${missing.length} need a doorKey, ` +
      `doorConfig ${configDoc.exists ? 'present' : 'absent (--apply creates it)'}\n`
  );
  if (configDoc.exists && existing?.['paramsChangedAt'] === undefined) {
    process.stdout.write(
      'WARNING: doorConfig has no paramsChangedAt. The route falls back to createdAt; any manual ' +
        'change of salt or iterations must set paramsChangedAt in the same write, or phones keep stale keys.\n'
    );
  }
  if (!values.apply) {
    process.stdout.write('dry run: nothing written. Re-run with --apply to write.\n');
    return;
  }

  try {
    const doorConfig = await store.getOrCreateConfig(showId);
    const { backfill } = await entriesWithKeys(read.tickets, doorConfig, showId, liveMode);
    // Each write carries the ticket's updateTime as read and the config is re-read per batch:
    // a ticket or config that changed meanwhile is skipped (the route keys it on its next call).
    const report = { skipped: 0 };
    await store.saveDoorKeys(backfill, { showId, report });
    process.stdout.write(
      `wrote doorKey on ${backfill.length - report.skipped} tickets, skipped ${report.skipped} ` +
        'that changed since they were read\n'
    );
  } catch (error) {
    fail(`write failed (${error instanceof Error ? error.name : 'unknown error'})`, EXIT_WRITE_FAILED);
  }
}

main().then(() => process.exit(EXIT_OK));
