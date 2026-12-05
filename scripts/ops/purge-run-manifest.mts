/**
 * Run-scoped purge MANIFEST for the launch E2E suite. DRY-RUN ONLY: this script reads and lists,
 * it has no removal code path of any kind. Whoever applies a purge does it by hand, from the
 * manifest, outside this script (Brad only, see learned.md).
 *
 * Usage:
 *   E2E_RUN_ID=e2el1203a pnpm exec tsx scripts/ops/purge-run-manifest.mts
 *   E2E_RUN_ID=e2el1203a pnpm exec tsx scripts/ops/purge-run-manifest.mts --fixture <snapshot.json>
 *
 * Selection: a document belongs to the run only through its plus-tagged email field (run id as a
 * whole token: inbox+nos-ticket-<run>-vip@domain); a document with no email field may instead
 * have a name or company field that STARTS with "E2E <run>". Message text is never matched.
 * The id must look like e2e<6-20 alphanumerics>. Storage paths are the Storage references found inside the
 * selected documents. Exit codes: 0 ok, 2 usage or refusal. Never prints an environment value.
 * Output stays inside .tmp/sandbox/e2e-launch/<run>/manifest.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const COLLECTIONS = [
  'orders',
  'tickets',
  'vendorStandOrders',
  'vendorApplications',
  'vendorSubmissions',
  'contactSubmissions',
  'sponsorEnquiries',
  'newsletterSubscribers',
] as const;
type RunCollection = (typeof COLLECTIONS)[number];

const EXPECTED_PROJECT_ID = 'saoc-webapp';
const ENV_FILE = '.env.local';
const RUN_ID_PATTERN = /^e2e[a-z0-9]{6,20}$/i;
const SCHEMA_VERSION = 1;
const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT_ROOT = path.join(PROJECT_ROOT, '.tmp', 'sandbox', 'e2e-launch');
const STORAGE_REF = /^(gs:\/\/\S+|https:\/\/(firebasestorage\.googleapis\.com|storage\.googleapis\.com)\/\S+)$/;

type PlainDoc = Record<string, unknown>;
type Snapshot = Record<RunCollection, Record<string, PlainDoc>>;

interface Manifest {
  schemaVersion: number;
  mode: 'dry-run';
  runId: string;
  source: 'live' | 'fixture';
  generatedAt: string;
  collections: Record<RunCollection, string[]>;
  storagePaths: string[];
  totals: { documents: number; storagePaths: number };
}

class ExitError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function say(line: string): void {
  process.stdout.write(line + '\n');
}

function plainValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainValue);
  if (value === null || typeof value !== 'object') return value === undefined ? null : value;
  const obj = value as Record<string, unknown>;
  if (typeof obj.toDate === 'function') return (obj.toDate as () => Date).call(obj).toISOString();
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) out[key] = plainValue(obj[key]);
  return out;
}

function collectStringValues(value: unknown, into: string[]): void {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) value.forEach((entry) => collectStringValues(entry, into));
  else if (value !== null && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((entry) => collectStringValues(entry, into));
  }
}

const EMAIL_KEY = /email/i;
const NAME_KEY = /(^|\.)(name|[a-z]*name|company|business|organisation|organization)$/i;
const PLUS_EMAIL = /^([^@\s+]+)\+([^@\s]+)@[^@\s]+$/;

interface Leaf {
  key: string;
  value: string;
}

function leaves(value: unknown, key: string, into: Leaf[]): Leaf[] {
  if (typeof value === 'string') into.push({ key, value });
  else if (Array.isArray(value)) value.forEach((entry) => leaves(entry, key, into));
  else if (value !== null && typeof value === 'object') {
    for (const [name, entry] of Object.entries(value as Record<string, unknown>)) leaves(entry, name, into);
  }
  return into;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A document belongs to the run only through the plus-tagged email field (run id as a whole
 * token of the tag). Only a document with NO email field at all may fall back to a name or
 * company field that STARTS with "E2E <run>". Message or body text is never matched.
 */
function docBelongsToRun(doc: PlainDoc, runId: string): boolean {
  const all = leaves(doc, '', []);
  const emails = all.filter((leaf) => EMAIL_KEY.test(leaf.key));
  if (emails.length > 0) {
    return emails.some((leaf) => {
      const match = PLUS_EMAIL.exec(leaf.value);
      return match !== null && match[2].toLowerCase().split('-').includes(runId.toLowerCase());
    });
  }
  const prefix = new RegExp(`^E2E ${escapeRegExp(runId)}\\b`, 'i');
  return all.some((leaf) => NAME_KEY.test(leaf.key) && prefix.test(leaf.value));
}

export function selectRun(snapshot: Snapshot, runId: string): Pick<Manifest, 'collections' | 'storagePaths'> {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new ExitError(2, 'selectRun needs a valid run id (e2e followed by 6-20 letters or digits)');
  }
  const collections = {} as Manifest['collections'];
  const storage = new Set<string>();
  for (const name of COLLECTIONS) {
    collections[name] = [];
    for (const [id, doc] of Object.entries(snapshot[name] ?? {})) {
      if (!docBelongsToRun(doc, runId)) continue;
      collections[name].push(id);
      const strings: string[] = [];
      collectStringValues(doc, strings);
      strings.filter((entry) => STORAGE_REF.test(entry)).forEach((entry) => storage.add(entry));
    }
    collections[name].sort();
  }
  return { collections, storagePaths: [...storage].sort() };
}

function readFixture(file: string): Snapshot {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(PROJECT_ROOT, file), 'utf8')) as Partial<Snapshot>; // trusted local fixture shape
  const out = {} as Snapshot;
  for (const name of COLLECTIONS) out[name] = parsed[name] ?? {};
  return out;
}

async function readLive(): Promise<Snapshot> {
  const envFile = path.join(PROJECT_ROOT, ENV_FILE);
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  if ((process.env.FIREBASE_ADMIN_PROJECT_ID ?? '') !== EXPECTED_PROJECT_ID) {
    throw new ExitError(2, `refusing live read: configured project is not ${EXPECTED_PROJECT_ID}`);
  }
  const { initAdmin } = await import('../../lib/firebase-admin.ts');
  const { getFirestore } = await import('firebase-admin/firestore');
  initAdmin();
  const db = getFirestore();
  const out = {} as Snapshot;
  for (const name of COLLECTIONS) {
    out[name] = {};
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) out[name][doc.id] = plainValue(doc.data()) as PlainDoc;
  }
  return out;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { fixture: { type: 'string' } } });
  const runId = process.env.E2E_RUN_ID ?? '';
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new ExitError(2, 'E2E_RUN_ID must be e2e followed by 6-20 letters or digits');
  }
  const source = values.fixture ? 'fixture' : 'live';
  const snapshot = values.fixture ? readFixture(values.fixture) : await readLive();
  const selected = selectRun(snapshot, runId);
  const documents = COLLECTIONS.reduce((sum, name) => sum + selected.collections[name].length, 0);
  const manifest: Manifest = {
    schemaVersion: SCHEMA_VERSION,
    mode: 'dry-run',
    runId,
    source,
    generatedAt: new Date().toISOString(),
    ...selected,
    totals: { documents, storagePaths: selected.storagePaths.length },
  };
  const outDir = path.join(OUT_ROOT, runId);
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'manifest.json');
  fs.writeFileSync(outFile, JSON.stringify(manifest, null, 2) + '\n');
  say(`dry-run manifest: ${documents} documents, ${selected.storagePaths.length} storage paths`);
  say(`written to ${path.relative(PROJECT_ROOT, outFile)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    if (error instanceof ExitError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(error.code);
    }
    throw error;
  });
}
