// Per-order GA purchase dedupe key; see docs/analytics.md. SERVER ONLY: imported by the confirmation page, never by a
// client component. The order's internal id (the Firestore order document id, never the booking reference) goes in,
// a one-way 16 hex key comes out. The key is passed to the page as a prop, kept in sessionStorage and never sent to GA.
import { createHash } from 'node:crypto';

export function purchaseDedupeKey(orderId: string): string {
  if (typeof orderId !== 'string' || orderId.trim() === '') return '';
  return createHash('sha256').update(`saoc-ga-purchase:${orderId}`).digest('hex').slice(0, 16);
}
