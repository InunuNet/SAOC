// Purchase dedupe for GA4. Client safe, pure, no imports; see docs/analytics.md.
// One purchase event per paid real order per browser session. The key is per order (from purchase-key.ts), so two
// distinct orders with the same total and items both report, and a reload of an order already reported does not.

export const PURCHASE_SENT_KEY = 'saoc-ga-purchase-sent';
const KEY_SHAPE = /^[0-9a-f]{16}$/;
const KEEP = 20;

export interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function read(store: KeyStore): string[] {
  try {
    const raw = store.getItem(PURCHASE_SENT_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

// True when the purchase must NOT be sent: the key is missing or malformed (no per-order identity, so no event),
// or this order is already recorded. A store that throws reads as empty, so the worst case is one repeat event.
export function purchaseAlreadySent(store: KeyStore | null, key: string): boolean {
  if (typeof key !== 'string' || !KEY_SHAPE.test(key)) return true;
  if (store === null) return false;
  return read(store).includes(key);
}

// The one place a purchase is sent. track returns true only when gtag took the event, so a rejected or failed event
// (an invalid value, a blocked gtag) never records the key and the next load can still report the order.
export function sendPurchaseOnce(store: KeyStore | null, key: string, track: () => boolean): boolean {
  if (purchaseAlreadySent(store, key)) return false;
  let ok = false;
  try {
    ok = track() === true;
  } catch {
    ok = false;
  }
  if (ok) rememberPurchase(store, key);
  return ok;
}

export function rememberPurchase(store: KeyStore | null, key: string): void {
  if (store === null || typeof key !== 'string' || !KEY_SHAPE.test(key)) return;
  try {
    const keys = read(store).filter((k) => k !== key);
    keys.push(key);
    store.setItem(PURCHASE_SENT_KEY, JSON.stringify(keys.slice(-KEEP)));
  } catch {
    // Storage blocked: the worst case is a repeat purchase event on a reload.
  }
}
