/**
 * F5: DRY-RUN-ONLY purge manifest for every launch round 2 run (ids matching e2e1203*).
 * This script reads and lists. It has no delete, update, set or write call against Firestore or
 * Storage: the only write is the manifest JSON under .tmp/sandbox/e2e-launch/e2e1203-all/.
 * Whoever applies a purge does it by hand from the manifest (Brad only). Never prints credentials.
 *
 * Usage: pnpm exec tsx e2e/launch/round2/r2-forms-purge-manifest.mts
 *
 * Selection. A document belongs to a run when a plus-tagged email field carries the run id as a
 * whole dash-separated token (inbox+nos-ticket-<run>-vip@domain), or, only for a document with no
 * email field, a name/company field starts with "E2E <run>". vendorApplicationAudit documents have
 * neither, so they follow their parent: any string value equal to a selected vendorApplications or
 * vendorSubmissions id selects them. Storage objects are the gs:// and firebasestorage URLs found
 * inside selected documents; each is checked with a read-only exists() call.
 */
import fs from 'node:fs';
import path from 'node:path';

const EXPECTED_PROJECT_ID = 'saoc-webapp';
const ENV_FILE = '/Users/vetus/ai/SAOC/.env.local';
const WORKTREE_ROOT = path.resolve(import.meta.dirname, '../../..');
const OUT_DIR = path.join(WORKTREE_ROOT, '.tmp', 'sandbox', 'e2e-launch', 'e2e1203-all');
const RUN_TOKEN = /^e2e1203[a-z0-9]*$/i;
const PLUS_EMAIL = /^([^@\s+]+)\+([^@\s]+)@[^@\s]+$/;
const NAME_PREFIX = /^E2E (e2e1203[a-z0-9]*)\b/i;
const EMAIL_KEY = /email/i;
const NAME_KEY = /(^|\.)(name|[a-z]*name|company|business|organisation|organization)$/i;
const GS_REF = /^gs:\/\/([^/]+)\/(.+)$/;
const HTTPS_REF = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/;

const PRIMARY = [
  'vendorApplications',
  'vendorSubmissions',
  'contactSubmissions',
  'sponsorEnquiries',
  'newsletterSubscribers',
] as const;
const FOLLOWERS = ['vendorApplicationAudit'] as const;
const ALL = [...PRIMARY, ...FOLLOWERS] as const;

type Doc = Record<string, unknown>;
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

/** The e2e1203* run id a document belongs to by its own fields, or null. */
function runOf(doc: Doc): string | null {
  const all = leaves(doc, '', []);
  const emails = all.filter((leaf) => EMAIL_KEY.test(leaf.key));
  if (emails.length > 0) {
    for (const leaf of emails) {
      const match = PLUS_EMAIL.exec(leaf.value);
      const token = match?.[2].toLowerCase().split('-').find((part) => RUN_TOKEN.test(part));
      if (token) return token;
    }
    return null;
  }
  for (const leaf of all) {
    if (!NAME_KEY.test(leaf.key)) continue;
    const match = NAME_PREFIX.exec(leaf.value);
    if (match) return match[1].toLowerCase();
  }
  return null;
}

function storageRef(value: string): { bucket: string; object: string } | null {
  const gs = GS_REF.exec(value);
  if (gs) return { bucket: gs[1], object: gs[2] };
  const https = HTTPS_REF.exec(value);
  if (https) return { bucket: https[1], object: decodeURIComponent(https[2]) };
  return null;
}

async function main(): Promise<void> {
  if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  if ((process.env.FIREBASE_ADMIN_PROJECT_ID ?? '') !== EXPECTED_PROJECT_ID) {
    throw new Error(`refusing live read: configured project is not ${EXPECTED_PROJECT_ID}`);
  }
  const { initAdmin } = await import(path.join(WORKTREE_ROOT, 'lib/firebase-admin.ts'));
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getStorage } = await import('firebase-admin/storage');
  initAdmin();
  const db = getFirestore();

  const byCollection: Record<string, Record<string, string>> = {};
  const parentIds = new Set<string>();
  const storageObjects = new Map<string, { bucket: string; object: string; run: string }>();

  for (const name of PRIMARY) {
    byCollection[name] = {};
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) {
      const run = runOf(doc.data());
      if (!run) continue;
      byCollection[name][doc.id] = run;
      if (name === 'vendorApplications' || name === 'vendorSubmissions') parentIds.add(doc.id);
      for (const leaf of leaves(doc.data(), '', [])) {
        const ref = storageRef(leaf.value);
        if (ref) storageObjects.set(`${ref.bucket}/${ref.object}`, { ...ref, run });
      }
    }
  }

  byCollection.vendorApplicationAudit = {};
  const audit = await db.collection('vendorApplicationAudit').get();
  for (const doc of audit.docs) {
    const strings = leaves(doc.data(), '', []).map((leaf) => leaf.value);
    const parent = strings.find((value) => parentIds.has(value));
    const own = runOf(doc.data());
    if (parent || own) byCollection.vendorApplicationAudit[doc.id] = own ?? 'follows-parent';
  }

  const storageReport: Array<{ path: string; run: string; exists: boolean }> = [];
  for (const [key, ref] of storageObjects) {
    const [exists] = await getStorage().bucket(ref.bucket).file(ref.object).exists();
    storageReport.push({ path: key, run: ref.run, exists });
  }

  const counts: Record<string, number> = {};
  const perRun: Record<string, Record<string, number>> = {};
  for (const name of ALL) {
    const entries = Object.entries(byCollection[name] ?? {});
    counts[name] = entries.length;
    for (const [, run] of entries) {
      perRun[run] ??= {};
      perRun[run][name] = (perRun[run][name] ?? 0) + 1;
    }
  }
  counts['storageObjects'] = storageReport.length;

  const manifest = {
    mode: 'dry-run',
    pattern: 'e2e1203*',
    generatedAt: new Date().toISOString(),
    counts,
    perRun,
    documentIds: Object.fromEntries(ALL.map((name) => [name, Object.keys(byCollection[name] ?? {}).sort()])),
    storage: storageReport,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  process.stdout.write(`${JSON.stringify({ counts, perRun })}\n`);
  process.stdout.write(`written to ${path.relative(WORKTREE_ROOT, path.join(OUT_DIR, 'manifest.json'))}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
});
