'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { NEWSLETTER_COPY } from '@/lib/newsletter-copy';
import { requestResend, type ResendRefusalCode } from '@/lib/ticket-resend-request';
import { createSingleFlight } from '@/lib/ticket-void-request';
import { StatusPill } from './StatusPill';
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from './tokens';

// Wording (post-golive-fixes-dec5 F12): single plain words from the task's own term, approved by
// Brad as proposed in goldens/f12/resend-labels.json (relayed by the team lead). Keep them here,
// in one place.
// Cancel and the failure sentence are the shipped admin ones (newsletter admin copy).
const RESEND_OPEN_LABEL = 'Resend email';
const RESEND_SUBMIT_LABEL = 'Resend email';
const RESEND_SENT_LABEL = 'Email sent';
const RESEND_FAILED_LABEL = 'Email failed';
const RESEND_TIMED_OUT_LABEL = 'Email may not have arrived';
const RESEND_NOT_RECORDED_LABEL = 'Email not recorded';
const RESEND_ALREADY_SENT_TEXT = 'This email was already sent. Send it again?';
const RESEND_COOLDOWN_TEXT = 'Wait a few minutes before sending again.';
const RESEND_LIMIT_TEXT = 'This order has reached its resend limit.';
const CANCEL_LABEL = NEWSLETTER_COPY.adminConfirmCancel;
const FAILURE_TEXT = NEWSLETTER_COPY.genericError;

const NOTICE_CLASS = 'border border-rule bg-ivory px-4 py-3 font-sans text-[14px] text-ink';

/** The order's receiptEmail.status as the tickets page reads it; null when nothing is recorded. */
export type ReceiptStatus = 'sent' | 'failed' | 'timed_out' | null;

const PILLS: Record<'sent' | 'failed' | 'timed_out' | 'none', { tone: string; label: string }> = {
  sent: { tone: 'paid', label: RESEND_SENT_LABEL },
  failed: { tone: 'cancelled', label: RESEND_FAILED_LABEL },
  timed_out: { tone: 'pending', label: RESEND_TIMED_OUT_LABEL },
  none: { tone: 'neutral', label: RESEND_NOT_RECORDED_LABEL },
};

const REFUSAL_TEXT: Record<Exclude<ResendRefusalCode, 'confirm-needed'>, string> = {
  cooldown: RESEND_COOLDOWN_TEXT,
  'limit-reached': RESEND_LIMIT_TEXT,
};

interface TicketResendControlProps {
  bookingRef: string;
  receiptStatus: ReceiptStatus;
}

/**
 * Two-step resend action for the ticket drawer footer. The email is one per order and goes to the
 * buyer address stored on the order: nothing here can name a recipient. The route enforces the
 * `resend-ticket-email` capability, the environment rule, the cooldown and the cap again.
 */
export function TicketResendControl({ bookingRef, receiptStatus }: TicketResendControlProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [alreadySent, setAlreadySent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [latest, setLatest] = useState<ReceiptStatus>(null);
  const runSingle = useRef(createSingleFlight()).current;
  const openerRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  // One key per open of the confirm step: a click after a lost answer reuses it, so it cannot send twice.
  const idempotencyKey = useRef<string | null>(null);

  // Cancel unmounts the confirm step, so focus goes back to the control that opened it.
  useEffect(() => {
    if (!confirming && returnFocus.current) {
      returnFocus.current = false;
      openerRef.current?.focus();
    }
  }, [confirming]);

  function open() {
    idempotencyKey.current = crypto.randomUUID();
    setConfirming(true);
  }

  function close() {
    returnFocus.current = true;
    idempotencyKey.current = null;
    setAlreadySent(false);
    setError('');
    setConfirming(false);
  }

  async function submit() {
    const key = idempotencyKey.current;
    if (key === null) return;
    const outcome = await runSingle(async () => {
      setBusy(true);
      setError('');
      try {
        return await requestResend(fetch, { bookingRef, idempotencyKey: key, confirmSent: alreadySent });
      } finally {
        setBusy(false);
      }
    });
    if (outcome === null) return;
    if (outcome.kind === 'refused') {
      if (outcome.code === 'confirm-needed') {
        setAlreadySent(true);
        return;
      }
      setError(REFUSAL_TEXT[outcome.code]);
      router.refresh();
      return;
    }
    if (outcome.kind === 'failed') {
      setLatest(null); // the refreshed order shows what was really recorded
      setError(FAILURE_TEXT);
      router.refresh();
      return;
    }
    setLatest(outcome.kind === 'sent' ? 'sent' : 'timed_out');
    close();
    router.refresh();
  }

  const shown = PILLS[latest ?? receiptStatus ?? 'none'];

  if (!confirming) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <StatusPill status={shown.tone} label={shown.label} />
        <button ref={openerRef} type="button" onClick={open} className={BUTTON_SECONDARY}>
          {RESEND_OPEN_LABEL}
        </button>
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-3">
      {error === '' ? null : (
        <p role="alert" className={NOTICE_CLASS}>
          {error}
        </p>
      )}
      {alreadySent ? (
        <p role="alert" className={NOTICE_CLASS}>
          {RESEND_ALREADY_SENT_TEXT}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void submit()} disabled={busy} aria-busy={busy} className={BUTTON_PRIMARY}>
          {RESEND_SUBMIT_LABEL}
        </button>
        <button type="button" onClick={close} disabled={busy} className={BUTTON_SECONDARY}>
          {CANCEL_LABEL}
        </button>
      </div>
    </div>
  );
}
