import { ReceiptSendTimeoutError } from '@/lib/receipt-record';

/** Hard cap on the buyer receipt send, so a hung send cannot hold back the caller's answer. */
export const RECEIPT_SEND_CAP_MS = 8000;

/**
 * Bounds the receipt send. On timeout it rejects with ReceiptSendTimeoutError (counted as a failed
 * receipt). The underlying send is NOT aborted or retried: it may still deliver late, and its
 * eventual rejection is swallowed so it cannot become an unhandled rejection. Shared by the
 * payment notification handler and the admin comp route.
 */
export async function withReceiptSendCap(
  send: () => Promise<void>,
  capMs: number = RECEIPT_SEND_CAP_MS
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ReceiptSendTimeoutError()), capMs);
  });
  const sending = send();
  sending.catch(() => undefined);
  try {
    await Promise.race([sending, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
