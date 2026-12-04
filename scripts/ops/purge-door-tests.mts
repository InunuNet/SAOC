/**
 * Door-test purge CLI (offline-door-checkin spec T3, door plan F3). Dry-run by default; --apply
 * is guarded. Removes only `doorTestTickets` and `doorTestAttempts` documents of one environment
 * whose stored reference is a TEST reference; the selection is `selectDoorTestPurge` (pure).
 * `checkinTestingLog` and every real collection are never read, listed or deleted.
 *
 * Usage:
 *   pnpm exec tsx scripts/ops/purge-door-tests.mts --env beta                 # dry run (read-only)
 *   PURGE_CONFIRM=<token> pnpm exec tsx scripts/ops/purge-door-tests.mts \
 *     --env beta --apply --manifest <path>                                    # deletes
 *   ... --fixture <snapshot.json> [--now <iso>] [--fixture-out <path>]        # no Firestore at all
 *
 * `--env live --apply` is Brad only, the same posture as purge-test-data.mts: it needs the
 * dry-run manifest, the confirm token and the configured production project.
 *
 * Exit codes: 0 ok, 2 usage/refusal, 3 apply gate failed. Output stays inside .tmp/sandbox.
 * Never prints, logs or writes an environment value.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { isStoredEnv } from '../../lib/checkin-testing/env.ts';
import { checkinEnvFor } from '../../lib/deploy-env.ts';
import {
  DOOR_TEST_ATTEMPTS_COLLECTION,
  DOOR_TEST_TICKETS_COLLECTION,
  selectDoorTestPurge,
  type PurgeCandidate,
  type PurgeSelection,
} from '../../lib/checkin-testing/purge-select.ts';

const MAX_MANIFEST_AGE_MS = 60 * 60 * 1000;
const SCHEMA_VERSION = 1;
const TOKEN_LENGTH = 12;
const BATCH_LIMIT = 400;
const ENV_FILE = '.env.local';
const EXPECTED_PROJECT_ID = 'saoc-webapp';
const DEFAULT_OUT_DIR = '.tmp/sandbox/door-purge';
const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const SANDBOX_ROOT = path.join(PROJECT_ROOT, '.tmp', 'sandbox');
const ENVS = ['local', 'beta', 'live'] as const;
const COLLECTIONS = [DOOR_TEST_TICKETS_COLLECTION, DOOR_TEST_ATTEMPTS_COLLECTION] as const;

type Env = (typeof ENVS)[number];
type Source = 'live' | 'fixture';

interface Options {
  env: Env;
  apply: boolean;
  manifest: string | null;
  outDir: string;
  fixture: string | null;
  fixtureOut: string | null;
  now: string | null;
}

interface Snapshot {
  now: string;
  projectId: string;
  collections: Record<string, Record<string, Record<string, unknown>>>;
}

interface Manifest {
  schemaVersion: number;
  mode: 'dry-run';
  source: Source;
  env: Env;
  projectId: string;
  generatedAt: string;
  selection: PurgeSelection;
  selectionDigest: string;
  confirmToken: string;
}

class ExitError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function say(line: string): void {
  process.stdout.write(line + '\n');
}

function resolveInsideSandbox(raw: string, label: string): string {
  const resolved = path.resolve(PROJECT_ROOT, raw);
  const rel = path.relative(SANDBOX_ROOT, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ExitError(2, `${label} must resolve inside .tmp/sandbox`);
  }
  return resolved;
}

function parseOptions(argv: string[]): Options {
  let values;
  try {
    values = parseArgs({
      args: argv,
      options: {
        env: { type: 'string' },
        apply: { type: 'boolean' },
        manifest: { type: 'string' },
        'out-dir': { type: 'string' },
        fixture: { type: 'string' },
        'fixture-out': { type: 'string' },
        now: { type: 'string' },
      },
      allowPositionals: false,
    }).values;
  } catch (err) {
    throw new ExitError(2, `usage error: ${err instanceof Error ? err.message : 'bad arguments'}`);
  }
  // The environment name goes through the app-wide model; an unknown one is refused, never purged.
  const named = ENVS.find((candidate) => candidate === values.env);
  const env = named ? checkinEnvFor(named) : 'unknown';
  if (!isStoredEnv(env)) throw new ExitError(2, '--env must be local, beta or live');
  const opts: Options = {
    env,
    apply: values.apply === true,
    manifest: values.manifest ?? null,
    outDir: values['out-dir'] ?? DEFAULT_OUT_DIR,
    fixture: values.fixture ?? null,
    fixtureOut: values['fixture-out'] ?? null,
    now: values.now ?? null,
  };
  if (opts.apply && !opts.manifest) throw new ExitError(2, '--apply requires --manifest <path>');
  if (!opts.apply && opts.manifest) throw new ExitError(2, '--manifest is only valid with --apply');
  if (opts.now && !opts.fixture) throw new ExitError(2, '--now is only valid with --fixture');
  if (opts.now && Number.isNaN(Date.parse(opts.now))) throw new ExitError(2, '--now is not a valid ISO date');
  if (opts.fixtureOut && !(opts.fixture && opts.apply)) {
    throw new ExitError(2, '--fixture-out requires --fixture and --apply');
  }
  return opts;
}

function candidatesOf(snapshot: Snapshot): PurgeCandidate[] {
  return COLLECTIONS.flatMap((collection) =>
    Object.entries(snapshot.collections[collection] ?? {}).map(([id, data]) => ({ collection, id, data })),
  );
}

function digestOf(env: Env, selection: PurgeSelection): string {
  return createHash('sha256').update(JSON.stringify({ env, selection })).digest('hex');
}

function readFixture(file: string, nowOverride: string | null): { snapshot: Snapshot; now: string } {
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8')) as Snapshot; // trusted local fixture shape
  for (const name of COLLECTIONS) snapshot.collections[name] ??= {};
  return { snapshot, now: nowOverride ?? snapshot.now };
}

function plainValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value === undefined ? null : value;
  return typeof (value as { toDate?: unknown }).toDate === 'function' ? null : value; // dates are not needed
}

async function readLive(): Promise<{ snapshot: Snapshot; now: string }> {
  if (fs.existsSync(path.join(PROJECT_ROOT, ENV_FILE))) process.loadEnvFile(path.join(PROJECT_ROOT, ENV_FILE));
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID ?? '';
  const { initAdmin } = await import('../../lib/firebase-admin.ts');
  const { getFirestore } = await import('firebase-admin/firestore');
  initAdmin();
  const db = getFirestore();
  const collections: Snapshot['collections'] = {};
  for (const name of COLLECTIONS) {
    collections[name] = {};
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) {
      const data = doc.data();
      collections[name][doc.id] = { env: plainValue(data.env), bookingRef: plainValue(data.bookingRef) };
    }
  }
  return { snapshot: { now: '', projectId, collections }, now: new Date().toISOString() };
}

async function readSource(opts: Options): Promise<{ snapshot: Snapshot; now: string; source: Source }> {
  if (opts.fixture) return { ...readFixture(opts.fixture, opts.now), source: 'fixture' };
  return { ...(await readLive()), source: 'live' };
}

function stamp(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

async function runDry(opts: Options): Promise<void> {
  const outDir = resolveInsideSandbox(opts.outDir, '--out-dir');
  const { snapshot, now, source } = await readSource(opts);
  const selection = selectDoorTestPurge({ env: opts.env, docs: candidatesOf(snapshot) });
  const selectionDigest = digestOf(opts.env, selection);
  const manifest: Manifest = {
    schemaVersion: SCHEMA_VERSION,
    mode: 'dry-run',
    source,
    env: opts.env,
    projectId: snapshot.projectId,
    generatedAt: now,
    selection,
    selectionDigest,
    confirmToken: selectionDigest.slice(0, TOKEN_LENGTH),
  };
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `manifest-${stamp(now)}.json`);
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  say(`DRY RUN (${source}, env ${opts.env}) at ${now}`);
  say(`  would delete: ${selection.delete.length}, refused: ${selection.refused.length}`);
  say(`manifest: ${path.relative(PROJECT_ROOT, file)}`);
  say(`confirm token: ${manifest.confirmToken}`);
}

function gateFail(message: string): never {
  throw new ExitError(3, `apply gate failed: ${message}`);
}

function loadManifest(file: string): Manifest {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.resolve(PROJECT_ROOT, file), 'utf8')) as Manifest; // validated below
  } catch {
    return gateFail('manifest missing or not valid JSON');
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.mode !== 'dry-run') {
    gateFail('not a door-test dry-run manifest');
  }
  if (!ENVS.includes(manifest.env) || digestOf(manifest.env, manifest.selection) !== manifest.selectionDigest) {
    gateFail('manifest selectionDigest does not match its selection');
  }
  return manifest;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function liveDeleter(): Promise<(batch: PurgeSelection['delete']) => Promise<void>> {
  const { getFirestore } = await import('firebase-admin/firestore');
  const db = getFirestore();
  return async (batch) => {
    const writer = db.batch();
    for (const ref of batch) writer.delete(db.collection(ref.collection).doc(ref.id));
    await writer.commit();
  };
}

function fixtureDeleter(snapshot: Snapshot): (batch: PurgeSelection['delete']) => Promise<void> {
  return async (batch) => {
    for (const ref of batch) delete snapshot.collections[ref.collection][ref.id];
  };
}

async function runApply(opts: Options): Promise<void> {
  const outDir = resolveInsideSandbox(opts.outDir, '--out-dir');
  const fixtureOut = opts.fixtureOut ? resolveInsideSandbox(opts.fixtureOut, '--fixture-out') : null;
  const manifest = loadManifest(opts.manifest ?? '');
  if (manifest.env !== opts.env) gateFail('manifest env does not match --env');
  const source: Source = opts.fixture ? 'fixture' : 'live';
  if (manifest.source !== source) gateFail(`a ${manifest.source} manifest cannot apply to ${source}`);
  const clockNow = opts.fixture && opts.now ? opts.now : new Date().toISOString();
  const age = Date.parse(clockNow) - Date.parse(manifest.generatedAt);
  if (Number.isNaN(age) || age < 0 || age > MAX_MANIFEST_AGE_MS) gateFail('manifest is older than 60 minutes');
  if (!process.env.PURGE_CONFIRM || process.env.PURGE_CONFIRM !== manifest.confirmToken) {
    gateFail('PURGE_CONFIRM does not match the manifest confirm token');
  }
  const read = await readSource({ ...opts, now: opts.fixture ? (opts.now ?? null) : null });
  if (source === 'live' && (read.snapshot.projectId !== EXPECTED_PROJECT_ID || manifest.projectId !== read.snapshot.projectId)) {
    gateFail('manifest projectId is not the configured project');
  }
  const fresh = selectDoorTestPurge({ env: opts.env, docs: candidatesOf(read.snapshot) });
  if (digestOf(opts.env, fresh) !== manifest.selectionDigest) {
    gateFail('selection drifted since the dry-run (a doc was added or removed)');
  }

  fs.mkdirSync(outDir, { recursive: true });
  const deleter = opts.fixture ? fixtureDeleter(read.snapshot) : await liveDeleter();
  // The full selection is printed BEFORE the first delete, so an interrupted run still shows what was targeted.
  say(`APPLY selection (${source}, env ${opts.env}): ${fresh.delete.length} document(s) to delete`);
  for (const ref of fresh.delete) say(`  delete ${ref.collection}/${ref.id}`);
  for (const batch of chunk(fresh.delete, BATCH_LIMIT)) await deleter(batch);
  fs.writeFileSync(
    path.join(outDir, `apply-result-${stamp(clockNow)}.json`),
    JSON.stringify({ env: opts.env, deleted: fresh.delete.length }, null, 2) + '\n',
  );
  if (fixtureOut) fs.writeFileSync(fixtureOut, JSON.stringify(read.snapshot, null, 2) + '\n');
  say(`APPLY complete (${source}, env ${opts.env}): deleted ${fresh.delete.length}`);
}

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2));
  if (opts.apply) await runApply(opts);
  else await runDry(opts);
}

main().catch((err: unknown) => {
  if (err instanceof ExitError) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = err.code;
    return;
  }
  process.stderr.write(`purge failed unexpectedly (${err instanceof Error ? err.name : 'unknown error'})\n`);
  process.exitCode = 1;
});
