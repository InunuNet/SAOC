/**
 * Read-only report of offline door uploads that did not apply cleanly (door plan F5): every
 * `checkinAttempts` record with source `offline-queued` that carries a conflict, or a clock that
 * had to be corrected by more than five minutes. Writes nothing, anywhere.
 *
 * Usage:
 *   pnpm exec tsx scripts/ops/door-conflict-report.mts
 *
 * Prints a count per conflict, then one line per record: event id, booking reference, device id,
 * conflict, the effective scan time and whether the phone clock was suspect. No names or e-mails
 * exist on these records. Credentials come from .env.local through dotenv, as
 * scripts/ops/backfill-door-keys.mts does.
 *
 * Exit codes: 0 ok (also when there is nothing to report), 2 usage or read failure.
 */

import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { config } from 'dotenv';
import { getFirestore } from 'firebase-admin/firestore';

import { CHECKIN_ATTEMPTS_COLLECTION } from '@/lib/checkin-audit';
import { initAdmin } from '@/lib/firebase-admin';

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const ENV_FILE = '.env.local';

function fail(message: string, code: number): never {
  process.stderr.write(`door-conflict-report: ${message}\n`);
  process.exit(code);
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : '-';
}

function instant(value: unknown): string {
  const toDate = (value as { toDate?: unknown } | null)?.toDate; // duck-typed Firestore Timestamp
  if (typeof toDate !== 'function') return '-';
  const date: unknown = toDate.call(value);
  return date instanceof Date && Number.isFinite(date.getTime()) ? date.toISOString() : '-';
}

async function main(): Promise<void> {
  parseArgs({ options: {}, strict: true });
  if (fs.existsSync(ENV_FILE)) config({ path: ENV_FILE, quiet: true });

  const snapshot = await getFirestore(initAdmin())
    .collection(CHECKIN_ATTEMPTS_COLLECTION)
    .where('source', '==', 'offline-queued')
    .get()
    .catch((error: unknown) =>
      fail(`reading ${CHECKIN_ATTEMPTS_COLLECTION} failed (${error instanceof Error ? error.name : 'unknown error'})`, EXIT_USAGE)
    );

  const flagged = snapshot.docs
    .map((doc) => doc.data())
    .filter((data) => typeof data['conflict'] === 'string' || data['clockSuspect'] === true);
  const counts = new Map<string, number>();
  for (const data of flagged) {
    const key = typeof data['conflict'] === 'string' ? data['conflict'] : 'clock-suspect';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  process.stdout.write(`${snapshot.size} offline records read, ${flagged.length} need a look\n`);
  for (const [conflict, count] of [...counts.entries()].sort()) process.stdout.write(`  ${conflict}: ${count}\n`);
  for (const data of flagged) {
    process.stdout.write(
      [
        text(data['eventId']),
        text(data['bookingRef']),
        text(data['deviceId']),
        text(data['conflict']),
        instant(data['effectiveScannedAt']),
        data['clockSuspect'] === true ? 'clock-suspect' : 'clock-ok',
      ].join('  ') + '\n'
    );
  }
}

main().then(() => process.exit(EXIT_OK));
