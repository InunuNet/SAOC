import { createHash } from 'node:crypto';

import { getFirestore } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';

/**
 * Comp issuing is idempotent per form submission. The control sends one client-generated key per
 * submission; the order id is derived from it, so a repeated key addresses the same order document
 * and the route returns that comp instead of writing a second one. The key is also stored on the
 * order as its idempotencyKey.
 */

// Literal, not imported from lib/orders: this module stays loadable where that one is replaced.
const ORDERS_COLLECTION = 'orders';
const TICKETS_COLLECTION = 'tickets';
const FINGERPRINT_SEPARATOR = ':';
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const ORDER_ID_PREFIX = 'comp-';
const ORDER_ID_HEX_LENGTH = 32;

export function isValidCompKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

/** Stable order document id for a key; the key itself is never used as an id. */
export function compOrderIdForKey(key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, ORDER_ID_HEX_LENGTH);
  return `${ORDER_ID_PREFIX}${digest}`;
}

export interface CompFingerprintParts {
  env: string;
  issuerUid: string;
  ticketType: string;
  chosenDay: string | null;
  attendeeName: string;
  attendeeEmail: string;
}

/**
 * What a comp submission asked for, hashed. It is stored with the order (as the tail of its
 * idempotencyKey), so the same key reused for a different attendee, ticket, issuer or environment
 * is a conflict, never a silent replay of the first comp.
 */
export function compFingerprint(parts: CompFingerprintParts): string {
  const canonical = JSON.stringify([
    parts.env,
    parts.issuerUid,
    parts.ticketType,
    parts.chosenDay,
    parts.attendeeName,
    parts.attendeeEmail,
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, ORDER_ID_HEX_LENGTH);
}

/** The value stored as the order's idempotencyKey tail: key and fingerprint, joined. */
export function compStoredKey(key: string, fingerprint: string): string {
  return `${key}${FINGERPRINT_SEPARATOR}${fingerprint}`;
}

export interface ExistingComp {
  orderId: string;
  /** The fingerprint stored with the order, null if it carries none. */
  fingerprint: string | null;
  bookingRef: string;
  emailSent: boolean;
}

/** The comp already written under this order id, or null. Read-only. */
export async function findExistingComp(orderId: string): Promise<ExistingComp | null> {
  const db = getFirestore(initAdmin());
  const order = await db.collection(ORDERS_COLLECTION).doc(orderId).get();
  if (!order.exists) return null;
  const positions = await db.collection(TICKETS_COLLECTION).where('orderId', '==', orderId).limit(1).get();
  const bookingRef = positions.docs[0]?.id;
  if (!bookingRef) return null;
  const receiptStatus = (order.data()?.['receiptEmail'] as { status?: string } | undefined)?.status; // shape written by recordReceiptOutcome
  const stored = String(order.data()?.['idempotencyKey'] ?? '');
  const fingerprint = stored.includes(FINGERPRINT_SEPARATOR)
    ? stored.slice(stored.lastIndexOf(FINGERPRINT_SEPARATOR) + 1)
    : null;
  return { orderId, fingerprint, bookingRef, emailSent: receiptStatus === 'sent' };
}
