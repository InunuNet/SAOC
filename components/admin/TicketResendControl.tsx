'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { NEWSLETTER_COPY } from '@/lib/newsletter-copy';
import { requestResend, type ResendRefusalCode } from '@/lib/ticket-resend-request';
import { createSingleFlight } from '@/lib/ticket-void-request';
import { StatusPill } from './StatusPill';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, FOCUS_RING } from './tokens';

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
const RESEND_CHANGED_TEXT = 'This order has changed. Reload the page and try again.';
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
  'order-changed': RESEND_CHANGED_TEXT,
};

/** What the confirm step shows and the claim re-checks: read on the server, never typed by the admin. */
export interface ResendPreview {
  /** The stored buyer address the mail goes to (display only). */
  recipient: string;
  ticketCount: number;
  /** Opaque (lib/ticket-resend.ts resendFingerprint); sent back so a changed order is refused. */
  fingerprint: string;
}

interface TicketResendControlProps {
  bookingRef: string;
  receiptStatus: ReceiptStatus;
  preview: ResendPreview;
}

function confirmText(preview: ResendPreview): string {
  if (preview.ticketCount === 1) {
    return `Sends this order's confirmation email, with its ticket, to ${preview.recipient}.`;
  }
  return `Sends this order's confirmation email, with all ${preview.ticketCount} tickets, to ${preview.recipient}.`;
}

/**
 * Two-step resend action for the ticket drawer footer. The email is one per order and goes to the
 * buyer address stored on the order: nothing here can name a recipient. The route enforces the
 * `resend-ticket-email` capability, the environment rule, the cooldown and the cap again.
 */
export function TicketResendControl({ bookingRef, receiptStatus, preview }: TicketResendControlProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [alreadySent, setAlreadySent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Shown above the idle row after a refusal collapses the confirm step.
  const [notice, setNotice] = useState('');
  const [limitReached, setLimitReached] = useState(false);
  // Always mounted, so a screen reader announces each outcome (WCAG 4.1.3).
  const [announcement, setAnnouncement] = useState('');
  const [latest, setLatest] = useState<ReceiptStatus>(null);
  const runSingle = useRef(createSingleFlight()).current;
  const openerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Takes focus when the opener is gone (limit reached), so focus never drops to the body.
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const returnFocus = useRef(false);
  // One key per open of the confirm step: a click after a lost answer reuses it, so it cannot send twice.
  const idempotencyKey = useRef<string | null>(null);

  // Focus lands on Cancel when the confirm step opens, so Enter pressed twice cannot send (WCAG 2.4.3).
  // Closing it returns focus to the control that opened it.
  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    if (returnFocus.current) {
      returnFocus.current = false;
      (openerRef.current ?? noticeRef.current)?.focus();
    }
  }, [confirming]);

  function open() {
    idempotencyKey.current = crypto.randomUUID();
    setNotice('');
    setAnnouncement('');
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
        return await requestResend(fetch, {
          bookingRef,
          idempotencyKey: key,
          confirmSent: alreadySent,
          expectedFingerprint: preview.fingerprint,
        });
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
      // A refusal collapses back to the idle row with the notice above it.
      const text = REFUSAL_TEXT[outcome.code];
      close();
      setNotice(text);
      setAnnouncement(text);
      if (outcome.code === 'limit-reached') setLimitReached(true);
      router.refresh();
      return;
    }
    if (outcome.kind === 'failed') {
      setLatest(null); // the refreshed order shows what was really recorded
      setError(FAILURE_TEXT);
      setAnnouncement(FAILURE_TEXT);
      router.refresh();
      return;
    }
    setLatest(outcome.kind === 'sent' ? 'sent' : 'timed_out');
    setAnnouncement(outcome.kind === 'sent' ? RESEND_SENT_LABEL : RESEND_TIMED_OUT_LABEL);
    close();
    router.refresh();
  }

  const shown = PILLS[latest ?? receiptStatus ?? 'none'];

  // One root for both steps, so the live region stays mounted while the step changes.
  return (
    <div className="flex w-full flex-col gap-3">
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {confirming ? (
        <>
          <p className={NOTICE_CLASS}>{confirmText(preview)}</p>
          {error === '' ? null : (
            <p role="alert" className={NOTICE_CLASS}>
              {error}
            </p>
          )}
          {alreadySent ? <p className={NOTICE_CLASS}>{RESEND_ALREADY_SENT_TEXT}</p> : null}
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => void submit()} disabled={busy} aria-busy={busy} className={BUTTON_PRIMARY}>
              {RESEND_SUBMIT_LABEL}
            </button>
            <button ref={cancelRef} type="button" onClick={close} disabled={busy} className={BUTTON_SECONDARY}>
              {CANCEL_LABEL}
            </button>
          </div>
        </>
      ) : (
        <>
          {notice === '' ? null : (
            <p ref={noticeRef} tabIndex={-1} className={`${NOTICE_CLASS} ${FOCUS_RING}`}>
              {notice}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <StatusPill status={shown.tone} label={shown.label} />
            {limitReached ? null : (
              <button ref={openerRef} type="button" onClick={open} className={BUTTON_SECONDARY}>
                {RESEND_OPEN_LABEL}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
