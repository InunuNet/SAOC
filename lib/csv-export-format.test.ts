import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { DecodedIdToken } from 'firebase-admin/auth';

import { formatAdminDateTime } from './admin-format';
import { CSV_BYTE_ORDER_MARK } from './csv-field';
import { handleNewsletterExport } from './newsletter-handler';

const TOKEN = { uid: 'staff' } as DecodedIdToken; // minimal token; the handler only forwards it

test('newsletter export body starts with a byte-order mark and declares utf-8', async () => {
  const result = await handleNewsletterExport({
    getSession: async () => ({ ok: true, decodedToken: TOKEN }),
    hasCapability: async () => true,
    origin: () => 'https://saoc.test',
    list: 'all',
    listSubscribers: async () => [],
  });
  assert.equal(result.status, 200);
  assert.ok(result.body.startsWith(CSV_BYTE_ORDER_MARK), 'body must start with U+FEFF');
  assert.equal(result.headers['Content-Type'], 'text/csv; charset=utf-8');
});

test('a purchase just after midnight SAST is shown on the SAST day, not the UTC day', () => {
  const shown = formatAdminDateTime(new Date('2027-02-28T22:30:00.000Z'));
  assert.match(shown, /01/, `expected 1 March in ${shown}`);
  assert.match(shown, /00:30/);
  assert.doesNotMatch(shown, /Z$|T22/);
});

test('the tickets export sends a byte-order mark, utf-8 charset and SAST purchase time', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'app/api/admin/export-csv/route.ts'),
    'utf8',
  );
  assert.ok(source.includes('CSV_BYTE_ORDER_MARK +'), 'body must be prefixed with the mark');
  assert.ok(source.includes("'text/csv; charset=utf-8'"), 'content type must carry the charset');
  assert.ok(source.includes('formatAdminDateTime('), 'purchasedAt must use the SAST formatter');
  assert.ok(!source.includes('toISOString()'), 'purchasedAt must not be a UTC ISO string');
});
