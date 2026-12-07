import { ReceiptSendTimeoutError } from '@/lib/receipt-record';

/** Hard cap on the comp attendee mail, so a hung send cannot hold back the admin's answer. */
export const RECEIPT_SEND_CAP_MS = 8000;

/**
 * Bounds the admin comp mail (comp route only: the paid confirmation path is deliberately
 * untouched). On timeout it rejects with ReceiptSendTimeoutError. The underlying send is NOT
 * aborted or retried and may still deliver, so `onLateSettle` is called once if the send settles
 * after the cap (null on delivery, the error otherwise); the caller uses it to correct the record.
 * A late rejection is always consumed here, so it can never become an unhandled rejection.
 */
export async function withReceiptSendCap(
  send: () => Promise<void>,
  onLateSettle?: (error: unknown | null) => void,
  capMs: number = RECEIPT_SEND_CAP_MS
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let capped = false;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      capped = true;
      reject(new ReceiptSendTimeoutError());
    }, capMs);
  });
  const sending = send();
  sending.then(
    () => {
      if (capped) onLateSettle?.(null);
    },
    (error: unknown) => {
      if (capped) onLateSettle?.(error);
    }
  );
  try {
    await Promise.race([sending, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
