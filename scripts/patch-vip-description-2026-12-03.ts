/**
 * One-off, idempotent patch: ticketType-vip `description` becomes Lee-Ann's 24 Nov wording
 * (launch copy blockers, 3 Dec 2026). Only `description` changes.
 *
 * Steps: back up the full current document JSON, patch with ifRevisionID, re-read and confirm
 * only `description` differs. The published document and its `drafts.` twin (if present) are
 * handled independently; a value other than the expected old text is skipped and reported.
 *
 * Env file path comes from SAOC_ENV_FILE (default: ./.env.local); values are never printed.
 * Backup path comes from SAOC_BACKUP_FILE (required).
 *
 * Run with: node --import tsx/esm scripts/patch-vip-description-2026-12-03.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createClient } from '@sanity/client';

const DOC_ID = 'ticketType-vip';
const DRAFT_PREFIX = 'drafts.';
const OLD_TEXT = 'Reception access plus full-weekend admission to the National Orchid Show.';
const NEW_TEXT = 'Exclusive VIP session on Thursday, 23 September 2027.';

type SanityDoc = Record<string, unknown> & { _id: string; _rev: string; description?: string };

function loadEnv(envPath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    env[trimmed.slice(0, eq)] = trimmed.slice(eq + 1).replace(/^["']|["']$/g, '');
  }
  return env;
}

function diffKeys(a: SanityDoc, b: SanityDoc): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

async function main() {
  const backupFile = process.env.SAOC_BACKUP_FILE;
  if (!backupFile) throw new Error('SAOC_BACKUP_FILE is required');
  const env = loadEnv(process.env.SAOC_ENV_FILE ?? path.join(process.cwd(), '.env.local'));
  const projectId = env.NEXT_PUBLIC_SANITY_PROJECT_ID;
  const dataset = env.NEXT_PUBLIC_SANITY_DATASET;
  const token = env.SANITY_API_TOKEN;
  if (!projectId || !dataset || !token) {
    throw new Error('Missing NEXT_PUBLIC_SANITY_PROJECT_ID / NEXT_PUBLIC_SANITY_DATASET / SANITY_API_TOKEN');
  }
  const client = createClient({ projectId, dataset, token, apiVersion: '2024-01-01', useCdn: false });

  const ids = [DOC_ID, `${DRAFT_PREFIX}${DOC_ID}`];
  const docs = await client.fetch<SanityDoc[]>(`*[_id in $ids]`, { ids });
  writeFileSync(backupFile, JSON.stringify(docs, null, 2));
  console.log(`backup written: ${docs.length} document(s)`);

  let failed = false;
  for (const before of docs) {
    if (before.description === NEW_TEXT) {
      console.log(`[already] ${before._id} rev ${before._rev}`);
      continue;
    }
    if (before.description !== OLD_TEXT) {
      console.log(`[SKIPPED] ${before._id}: unexpected description ${JSON.stringify(before.description)}`);
      failed = true;
      continue;
    }
    await client.patch(before._id).ifRevisionId(before._rev).set({ description: NEW_TEXT }).commit();
    const after = await client.getDocument<SanityDoc>(before._id);
    if (!after) throw new Error(`Read-back returned nothing for ${before._id}`);
    const changed = diffKeys(before, after).filter((k) => k !== '_rev' && k !== '_updatedAt');
    console.log(`[patched] ${before._id} rev ${before._rev} -> ${after._rev}`);
    console.log(`  changed fields: ${changed.join(', ')}`);
    if (changed.length !== 1 || changed[0] !== 'description' || after.description !== NEW_TEXT) {
      throw new Error(`Unexpected change set on ${before._id}`);
    }
  }
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
