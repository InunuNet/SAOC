'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { NEWSLETTER_COPY } from '@/lib/newsletter-copy';
import { createSingleFlight, requestVoid } from '@/lib/ticket-void-request';
import { StatusPill } from './StatusPill';
import { focusIsInOrLost } from './focus-ownership';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, FOCUS_RING } from './tokens';

// WORDING GAP (spec offline-door-checkin B9 G11, "void action in /admin/tickets: button, reason
// field, confirmation"): no approved wording exists for any of the three words below. They are
// single plain words, the spec's own term for the action, and need the designer's confirmation.
// Cancel and the failure sentence are the shipped admin ones (newsletter admin copy).
export const VOIDED_LABEL = 'Voided';
const VOID_ACTION_LABEL = 'Void';
const VOID_REASON_LABEL = 'Reason';
const CANCEL_LABEL = NEWSLETTER_COPY.adminConfirmCancel;
const FAILURE_TEXT = NEWSLETTER_COPY.genericError;

const REASON_MAX_LENGTH = 200; // matches VOID_REASON_MAX_LENGTH in lib/ticket-void.ts (server-only module)
const FIELD_LABEL_CLASS = 'font-mono text-[11px] uppercase tracking-[0.12em] text-muted';
const FIELD_CLASS = `h-11 w-full rounded-[2px] border border-rule bg-ivory px-3 font-sans text-[16px] text-ink ${FOCUS_RING}`;

interface TicketVoidControlProps {
  bookingRef: string;
  /** Called once the void succeeded, before the refresh that marks the row voided. */
  onVoided?: () => void;
}

/**
 * Two-step void action for the ticket drawer footer: the first control opens the reason field
 * and the confirming control, the second sends the request. Same drawer-footer pattern as the
 * newsletter unsubscribe action (primary button plus Cancel); no window.confirm.
 */
export function TicketVoidControl({ bookingRef, onVoided }: TicketVoidControlProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [voided, setVoided] = useState(false);
  const runSingle = useRef(createSingleFlight()).current;
  const openerRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const claimFocus = useRef(false);
  const statusRef = useRef<HTMLSpanElement>(null);
  const mounted = useRef(false);

  // An unmounted control (drawer closed mid-request) must not report back to the table.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The "Voided" status takes focus: the confirm button that held it has just unmounted.
  useEffect(() => {
    if (voided && claimFocus.current) statusRef.current?.focus();
  }, [voided]);

  // Designer F8: Cancel unmounts the confirm step, so focus goes back to the control that opened it.
  useEffect(() => {
    if (!confirming && returnFocus.current) {
      returnFocus.current = false;
      openerRef.current?.focus();
    }
  }, [confirming]);

  async function submit() {
    const outcome = await runSingle(async () => {
      setBusy(true);
      setError('');
      try {
        return await requestVoid(fetch, bookingRef, reason);
      } finally {
        setBusy(false);
      }
    });
    if (outcome === null) return;
    if (outcome === 'failed') {
      setError(FAILURE_TEXT);
      return;
    }
    claimFocus.current = focusIsInOrLost(rootRef.current);
    setVoided(true);
    // Only a void this request made keeps the control on screen through the refresh; a ticket
    // voided elsewhere shows "Voided" briefly, then the footer goes, as before.
    if (outcome === 'voided' && mounted.current) onVoided?.();
    router.refresh();
  }

  // The status node stays mounted (empty) from the first render, in the same tree position in
  // every state, so assistive tech announces the pill when it is injected.
  const statusNode = (
    <span
      ref={statusRef}
      role="status"
      tabIndex={-1}
      className={voided ? `inline-flex ${FOCUS_RING}` : 'sr-only'}
    >
      {voided ? <StatusPill status="cancelled" label={VOIDED_LABEL} /> : null}
    </span>
  );

  // The alert node stays mounted (empty) from the first render, first in the wrapper in every
  // state, so the failure text is announced when injected. It takes no space while empty.
  const alertNode = (
    <p
      role="alert"
      className={
        error === ''
          ? 'sr-only'
          : 'border border-rule bg-ivory px-4 py-3 font-sans text-[14px] text-ink'
      }
    >
      {error}
    </p>
  );

  const stepping = !voided && confirming;

  return (
    <>
      <div ref={rootRef} className={stepping ? 'flex w-full flex-col gap-3' : 'contents'}>
        {alertNode}
        {voided ? null : confirming ? confirmStep() : openStep()}
      </div>
      {statusNode}
    </>
  );

  function openStep() {
    return (
      <button
        ref={openerRef}
        type="button"
        onClick={() => {
          setError('');
          setConfirming(true);
        }}
        className={BUTTON_SECONDARY}
      >
        {VOID_ACTION_LABEL}
      </button>
    );
  }

  function confirmStep() {
    return (
      <>
        <label className="flex flex-col gap-1">
          <span className={FIELD_LABEL_CLASS}>{VOID_REASON_LABEL}</span>
          <input
            type="text"
            autoFocus
            value={reason}
            maxLength={REASON_MAX_LENGTH}
            onChange={(event) => setReason(event.target.value)}
            disabled={busy}
            className={FIELD_CLASS}
          />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy}
            aria-busy={busy}
            className={BUTTON_PRIMARY}
          >
            {VOID_ACTION_LABEL}
          </button>
          <button
            type="button"
            onClick={() => {
              returnFocus.current = true;
              setError('');
              setConfirming(false);
            }}
            disabled={busy}
            className={BUTTON_SECONDARY}
          >
            {CANCEL_LABEL}
          </button>
        </div>
      </>
    );
  }
}
