'use client';

import { useEffect, useRef, useState } from 'react';

import { NEWSLETTER_COPY } from '@/lib/newsletter-copy';
import { createSingleFlight } from '@/lib/ticket-void-request';
import { focusIsInOrLost } from './focus-ownership';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, FOCUS_RING } from './tokens';

const OPEN_LABEL = 'Disable payment link';
const CONFIRM_LABEL = 'Disable link';
const DONE_TEXT = 'Payment link disabled.';
const CANCEL_LABEL = NEWSLETTER_COPY.adminConfirmCancel;
const FAILURE_TEXT = NEWSLETTER_COPY.genericError;

interface VendorPaymentLinkRevokeControlProps {
  /** True while another payment-link action for this vendor is in flight: every button is off. */
  disabled: boolean;
  /** Sends the revoke request (owned by the table); resolves true when the server confirmed,
   *  false when it failed, and null when nothing was sent (another link action is in flight). */
  onRevoke: () => Promise<boolean | null>;
}

/**
 * Two-step "Disable payment link" action (SEC-22, D4), same pattern as TicketVoidControl: the
 * first button opens the confirm step, the second sends the request. Stops every link for the
 * vendor until the next "Get new payment link"; a payment already at the bank still settles.
 */
export function VendorPaymentLinkRevokeControl({
  disabled,
  onRevoke,
}: VendorPaymentLinkRevokeControlProps) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  // Synchronous single-flight guard, as TicketVoidControl: two clicks in one tick send one request.
  const runSingle = useRef(createSingleFlight()).current;
  const openerRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const claimFocus = useRef(false);
  const statusRef = useRef<HTMLParagraphElement>(null);

  // The success message takes focus: the confirm button that held it has just unmounted.
  useEffect(() => {
    if (done && claimFocus.current) statusRef.current?.focus();
  }, [done]);

  useEffect(() => {
    if (!confirming && returnFocus.current) {
      returnFocus.current = false;
      openerRef.current?.focus();
    }
  }, [confirming]);

  async function submit() {
    if (disabled) return;
    const revoked = await runSingle(async () => {
      setBusy(true);
      setError('');
      try {
        return await onRevoke();
      } catch {
        return false;
      } finally {
        setBusy(false);
      }
    });
    // null: a guard refused (this control's or the table's); nothing was sent, so nothing to report.
    if (revoked === null) return;
    if (!revoked) {
      setError(FAILURE_TEXT);
      return;
    }
    claimFocus.current = focusIsInOrLost(rootRef.current);
    setDone(true);
    setConfirming(false);
  }

  // The status node stays mounted (empty) from the first render, in the same tree position in
  // every state, so assistive tech announces the text when it is injected. It is
  // screen-reader-only until it has something to say.
  const statusNode = (
    <p
      ref={statusRef}
      role="status"
      tabIndex={-1}
      className={
        done
          ? `flex min-h-[44px] items-center font-sans text-[14px] text-muted ${FOCUS_RING}`
          : 'sr-only'
      }
    >
      {done ? DONE_TEXT : ''}
    </p>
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

  const stepping = !done && confirming;

  return (
    <>
      <div ref={rootRef} className={stepping ? 'flex w-full flex-col gap-2' : 'contents'}>
        {alertNode}
        {done ? null : confirming ? confirmStep() : openStep()}
      </div>
      {statusNode}
    </>
  );

  function openStep() {
    return (
      <button
        ref={openerRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          setError('');
          setConfirming(true);
        }}
        className={BUTTON_SECONDARY}
      >
        {OPEN_LABEL}
      </button>
    );
  }

  function confirmStep() {
    return (
      <>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void submit()}
            disabled={disabled || busy}
            aria-busy={busy}
            className={BUTTON_PRIMARY}
          >
            {CONFIRM_LABEL}
          </button>
          <button
            type="button"
            onClick={() => {
              returnFocus.current = true;
              setError('');
              setConfirming(false);
            }}
            disabled={disabled || busy}
            className={BUTTON_SECONDARY}
          >
            {CANCEL_LABEL}
          </button>
        </div>
      </>
    );
  }
}
