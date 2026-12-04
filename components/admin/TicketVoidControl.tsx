'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

import { NEWSLETTER_COPY } from '@/lib/newsletter-copy';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, FOCUS_RING } from './tokens';

// WORDING GAP (spec offline-door-checkin B9 G11, "void action in /admin/tickets: button, reason
// field, confirmation"): no approved wording exists for any of the three words below. They are
// single plain words, the spec's own term for the action, and need the designer's confirmation.
// Cancel and the failure sentence are the shipped admin ones (newsletter admin copy).
const VOID_ACTION_LABEL = 'Void';
const VOID_REASON_LABEL = 'Reason';
const CANCEL_LABEL = NEWSLETTER_COPY.adminConfirmCancel;
const FAILURE_TEXT = NEWSLETTER_COPY.genericError;

const VOID_ENDPOINT = '/api/admin/tickets/void';
const REASON_MAX_LENGTH = 200; // matches VOID_REASON_MAX_LENGTH in lib/ticket-void.ts (server-only module)
const FIELD_LABEL_CLASS = 'font-mono text-[11px] uppercase tracking-[0.12em] text-muted';
const FIELD_CLASS = `h-11 w-full rounded-[2px] border border-rule bg-ivory px-3 font-sans text-[16px] text-ink ${FOCUS_RING}`;

interface TicketVoidControlProps {
  bookingRef: string;
}

/**
 * Two-step void action for the ticket drawer footer: the first control opens the reason field
 * and the confirming control, the second sends the request. Same drawer-footer pattern as the
 * newsletter unsubscribe action (primary button plus Cancel); no window.confirm.
 */
export function TicketVoidControl({ bookingRef }: TicketVoidControlProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(VOID_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingRef, reason }),
      });
      if (!res.ok) {
        setError(FAILURE_TEXT);
        return;
      }
      setConfirming(false);
      router.refresh();
    } catch {
      setError(FAILURE_TEXT);
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <button type="button" onClick={() => setConfirming(true)} className={BUTTON_SECONDARY}>
        {VOID_ACTION_LABEL}
      </button>
    );
  }

  return (
    <div className="flex w-full flex-col gap-3">
      {error === '' ? null : (
        <p role="alert" className="border border-rule bg-ivory px-4 py-3 font-sans text-[14px] text-ink">
          {error}
        </p>
      )}
      <label className="flex flex-col gap-1">
        <span className={FIELD_LABEL_CLASS}>{VOID_REASON_LABEL}</span>
        <input
          type="text"
          value={reason}
          maxLength={REASON_MAX_LENGTH}
          onChange={(event) => setReason(event.target.value)}
          disabled={busy}
          className={FIELD_CLASS}
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void submit()} disabled={busy} aria-busy={busy} className={BUTTON_PRIMARY}>
          {VOID_ACTION_LABEL}
        </button>
        <button type="button" onClick={() => setConfirming(false)} disabled={busy} className={BUTTON_SECONDARY}>
          {CANCEL_LABEL}
        </button>
      </div>
    </div>
  );
}
