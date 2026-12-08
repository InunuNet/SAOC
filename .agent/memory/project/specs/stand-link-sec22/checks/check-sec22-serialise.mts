/**
 * SEC-22 (spec stand-link-sec22, D4): the link record never reaches a browser. The admin vendor
 * list passes serializeVendorSubmission() output straight into the 'use client' VendorReviewTable,
 * so the serialiser must drop `standPaymentLink` (nonce included) while keeping every other field.
 *
 *   npx tsx .agent/memory/project/specs/stand-link-sec22/checks/check-sec22-serialise.mts
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SEC22_REPO_ROOT ?? path.resolve(HERE, '../../../../../..');
const { serializeVendorSubmission } = (await import(
  pathToFileURL(path.join(ROOT, 'lib/firestore-serialization.ts')).href
)) as { serializeVendorSubmission: (id: string, data: Record<string, unknown>) => Record<string, unknown> };

const failures: string[] = [];
const issued = { toDate: () => new Date('2027-03-01T10:00:00Z') };
const out = serializeVendorSubmission('sub-1', {
  status: 'approved',
  businessName: 'Fynbos Pottery',
  submittedAt: issued,
  standPaymentLink: { nonce: 'secret-nonce-0123', issuedAt: issued, expiresAt: issued, issuedBy: 'a@saoc.co.za', revokedAt: null, revokedBy: null },
});

if (Object.hasOwn(out, 'standPaymentLink')) failures.push('serializeVendorSubmission must drop standPaymentLink');
if (JSON.stringify(out).includes('secret-nonce-0123')) failures.push('the link nonce must not appear anywhere in the serialised submission');
if (out.businessName !== 'Fynbos Pottery' || out.status !== 'approved' || out.id !== 'sub-1') failures.push('every other field must be kept');
if (!(out.submittedAt instanceof Date)) failures.push('timestamps must still be converted to Date');

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} failure(s).`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('PASS: the stand payment link record never reaches a client component');
