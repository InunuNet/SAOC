import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { DocumentReference, Firestore } from 'firebase-admin/firestore';

import { commitReviewTransition } from './admin-review-transaction';
import { decideVendorApplicationTransition } from './vendor-application-review';

type Doc = { status: string } & Record<string, unknown>;

/** In-memory db whose transactions run one at a time, like Firestore's retry-on-contention. */
function fakeDb(doc: Doc | null): { db: Firestore; ref: DocumentReference; current: () => Doc | null } {
  let stored = doc;
  const fake = {
    async runTransaction<T>(work: (transaction: unknown) => Promise<T>): Promise<T> {
      return work({
        async get() {
          return { exists: stored !== null, data: () => (stored ? { ...stored } : undefined) };
        },
        update(_ref: unknown, patch: object) {
          stored = { ...(stored as Doc), ...patch };
        },
      });
    },
  };
  // Cast: the fake implements only the two members commitReviewTransition calls.
  return { db: fake as unknown as Firestore, ref: {} as DocumentReference, current: () => stored };
}

const approve = (data: Record<string, unknown>) =>
  decideVendorApplicationTransition({
    currentStatus: data.status as 'pending',
    action: 'approve',
    reviewerEmail: 'a@saoc.test',
    now: new Date('2027-01-01T00:00:00Z'),
  });

test('the second of two approvals is refused and writes nothing', async () => {
  const { db, ref, current } = fakeDb({ status: 'pending' });
  const first = await commitReviewTransition(db, ref, approve);
  const second = await commitReviewTransition(db, ref, approve);
  assert.equal(first.kind, 'committed');
  assert.equal(second.kind, 'refused');
  assert.equal(current()?.status, 'approved');
});

test('a missing document is reported, not written', async () => {
  const { db, ref } = fakeDb(null);
  const outcome = await commitReviewTransition(db, ref, approve);
  assert.equal(outcome.kind, 'not-found');
});

/**
 * Top-level keys of the object literal passed to each `await ref.update({ ... })`, in order. A
 * spread counts as the key `...`; an argument that is not an object literal yields `['<not-literal>']`.
 */
function directUpdateKeys(source: string): string[][] {
  const results: string[][] = [];
  const marker = 'await ref.update(';
  let from = source.indexOf(marker);
  while (from >= 0) {
    let i = from + marker.length;
    while (/\s/.test(source[i] ?? '')) i += 1;
    if (source[i] !== '{') {
      results.push(['<not-literal>']);
    } else {
      results.push(topLevelKeys(source, i));
    }
    from = source.indexOf(marker, from + marker.length);
  }
  return results;
}

function topLevelKeys(source: string, openAt: number): string[] {
  const keys: string[] = [];
  let depth = 0;
  let piece = '';
  const flush = (): void => {
    const match = /^\s*(\.\.\.|[\w$]+|['"][^'"]+['"])/.exec(piece);
    if (match?.[1] !== undefined) keys.push(match[1].replace(/['"]/g, ''));
    piece = '';
  };
  for (let i = openAt; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    if (ch === "'" || ch === '"' || ch === '`') {
      const close = source.indexOf(ch, i + 1);
      const end = close < 0 ? source.length - 1 : close;
      if (depth === 1) piece += source.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') depth += 1;
    if (ch === '}' || ch === ')' || ch === ']') depth -= 1;
    if (depth === 0) {
      flush();
      break;
    }
    if (depth === 1 && ch === ',') {
      flush();
      continue;
    }
    if (depth === 1 && ch === '{' && piece === '') continue;
    piece += ch;
  }
  return keys;
}

test('both review routes commit through the transaction helper', () => {
  const routes = [
    'app/api/admin/vendors/applications/[id]/review/route.ts',
    'app/api/admin/vendors/[id]/review/route.ts',
  ];
  for (const route of routes) {
    const source = readFileSync(path.join(process.cwd(), route), 'utf8');
    assert.ok(source.includes('commitReviewTransition('), `${route} must use the helper`);
    // The review decision itself must only be written inside the helper. The one direct update
    // allowed is the stand-payment link record written before its email (SEC-22, #379 a30be4556).
    const updates = directUpdateKeys(source);
    for (const keys of updates) {
      assert.deepEqual(keys, ['standPaymentLink'], `${route}: a direct update may write only standPaymentLink`);
    }
    assert.equal(
      (source.match(/await ref\.update\(/g) ?? []).length,
      updates.length,
      `${route} has an update call the check could not classify`,
    );
  }
});
