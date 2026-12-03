/**
 * Read-only Firestore lookup of ONE newsletter test subscriber, for the round 2 forms specs.
 * Usage: tsx r2-forms-token.mts <email>           prints only the unsubscribe token
 *        tsx r2-forms-token.mts <email> --state   prints {"status","topics"} as JSON
 * Refuses any address that is not a plus-tagged e2e address. It writes nothing and never
 * prints credentials. Credentials come from the main checkout's env file, the way
 * scripts/ops/purge-run-manifest.mts reads them.
 */
import fs from 'node:fs';
import path from 'node:path';

const EXPECTED_PROJECT_ID = 'saoc-webapp';
const ENV_FILE = '/Users/vetus/ai/SAOC/.env.local';
const TEST_ADDRESS = /^[^@\s+]+\+[a-z]+-[a-z0-9-]*e2e[a-z0-9]{6,20}[a-z0-9-]*@[^@\s]+$/i;
const WORKTREE_ROOT = path.resolve(import.meta.dirname, '../../..');

async function main(): Promise<void> {
  const email = (process.argv[2] ?? '').trim().toLowerCase();
  const stateOnly = process.argv[3] === '--state';
  if (!TEST_ADDRESS.test(email)) throw new Error('refusing: not a tagged e2e test address');
  if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  if ((process.env.FIREBASE_ADMIN_PROJECT_ID ?? '') !== EXPECTED_PROJECT_ID) {
    throw new Error(`refusing: configured project is not ${EXPECTED_PROJECT_ID}`);
  }
  const { initAdmin } = await import(path.join(WORKTREE_ROOT, 'lib/firebase-admin.ts'));
  const { getFirestore } = await import('firebase-admin/firestore');
  const { newsletterDocId } = await import(path.join(WORKTREE_ROOT, 'lib/newsletter.ts'));
  initAdmin();
  const snap = await getFirestore().collection('newsletterSubscribers').doc(newsletterDocId(email)).get();
  if (!snap.exists) throw new Error('subscriber not found');
  const data = snap.data() ?? {};
  if (stateOnly) {
    process.stdout.write(JSON.stringify({ status: data.status, topics: data.topics ?? [] }) + '\n');
  } else {
    process.stdout.write(String(data.unsubscribeToken) + '\n');
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
});
