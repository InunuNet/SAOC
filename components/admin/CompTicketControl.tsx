'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import type { CompTicketOption } from '@/lib/comp-ticket-options';
import { requestComp } from '@/lib/comp-ticket-request';
import { NEWSLETTER_COPY } from '@/lib/newsletter-copy';
import { formatShowDay } from '@/lib/show-day-format';
import { createSingleFlight } from '@/lib/ticket-void-request';
import { StatusPill } from './StatusPill';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, CARD_CLASS, FOCUS_RING } from './tokens';

// WORDING GAP (T-BUG 9): no approved admin wording exists for issuing a complimentary ticket.
// The labels below are single plain words from the spec's own term ("comp"); they need the
// designer's confirmation. Cancel and the failure sentence are the shipped admin ones.
const OPEN_LABEL = 'Issue comp';
const SUBMIT_LABEL = 'Issue comp';
const NAME_LABEL = 'Attendee name';
const EMAIL_LABEL = 'Attendee email';
const TYPE_LABEL = 'Ticket type';
const DAY_LABEL = 'Visit day';
const ISSUED_LABEL = 'Issued';
const DONE_LABEL = 'Done'; // lead ruling: internal admin label for closing the issued card
const EMAIL_NOT_SENT_TEXT = 'The email did not send. Give the attendee this booking reference:';
const CANCEL_LABEL = NEWSLETTER_COPY.adminConfirmCancel;
const FAILURE_TEXT = NEWSLETTER_COPY.genericError;

const FIELD_LABEL_CLASS = 'font-mono text-[11px] uppercase tracking-[0.12em] text-muted';
const FIELD_CLASS = `h-11 w-full rounded-[2px] border border-rule bg-ivory px-3 font-sans text-[16px] text-ink ${FOCUS_RING}`;
const NOTICE_CLASS = 'border border-rule bg-ivory px-4 py-3 font-sans text-[14px] text-ink';

interface CompTicketControlProps {
  showId: string;
  options: CompTicketOption[];
}

/**
 * Owner/manager control above the tickets table: opens a short form, posts one comp, then shows
 * the booking reference. The route enforces the `issue-comp` capability again; this control is
 * only rendered for someone the route will accept.
 */
export function CompTicketControl({ showId, options }: CompTicketControlProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [ticketType, setTicketType] = useState('');
  const [day, setDay] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ bookingRef: string; emailSent: boolean } | null>(null);
  const runSingle = useRef(createSingleFlight()).current;
  const openerRef = useRef<HTMLButtonElement>(null);
  const issuedRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  // The key of the last submission: reused only while the form content is unchanged, so a retry
  // after a lost answer cannot issue twice and an edited form is a new submission.
  const submission = useRef<{ fingerprint: string; key: string } | null>(null);

  // Closing the form or the issued card unmounts it, so focus returns to the opener.
  useEffect(() => {
    if (!open && returnFocus.current) {
      returnFocus.current = false;
      openerRef.current?.focus();
    }
  }, [open]);

  // A successful issue replaces the form, so focus moves to the issued card.
  useEffect(() => {
    if (result) issuedRef.current?.focus();
  }, [result]);

  function close() {
    reset();
    returnFocus.current = true;
    setOpen(false);
  }

  const selected = options.find((option) => option.slug === ticketType) ?? null;
  const days = selected?.days ?? null;
  const ready =
    name.trim() !== '' && email.trim() !== '' && selected !== null && (days === null || day !== '');

  function reset() {
    setName('');
    setEmail('');
    setTicketType('');
    setDay('');
    setError('');
    setResult(null);
    submission.current = null;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!ready) return;
    const fingerprint = JSON.stringify([name, email, ticketType, days === null ? null : day]);
    if (submission.current?.fingerprint !== fingerprint) {
      submission.current = { fingerprint, key: crypto.randomUUID() };
    }
    const idempotencyKey = submission.current.key;
    const outcome = await runSingle(async () => {
      setBusy(true);
      setError('');
      try {
        return await requestComp(fetch, {
          showId,
          attendeeName: name,
          attendeeEmail: email,
          ticketType,
          chosenDay: days === null ? null : day,
          idempotencyKey,
        });
      } finally {
        setBusy(false);
      }
    });
    if (outcome === null) return;
    if (outcome.kind === 'refused') {
      setError(outcome.message);
      return;
    }
    if (outcome.kind === 'failed') {
      setError(FAILURE_TEXT);
      return;
    }
    setResult({ bookingRef: outcome.bookingRef, emailSent: outcome.emailSent });
    router.refresh();
  }

  if (!open) {
    return (
      <div className="mb-6">
        <button ref={openerRef} type="button" onClick={() => setOpen(true)} className={BUTTON_SECONDARY}>
          {OPEN_LABEL}
        </button>
      </div>
    );
  }

  if (result) {
    return (
      <div ref={issuedRef} tabIndex={-1} className={`mb-6 flex flex-col gap-3 outline-none ${CARD_CLASS}`}>
        <div role="status" className="flex items-center gap-3">
          <StatusPill status="paid" label={ISSUED_LABEL} />
          <span className="font-mono text-[13px] text-ink">{result.bookingRef}</span>
        </div>
        {result.emailSent ? null : (
          <p role="alert" className={NOTICE_CLASS}>
            {EMAIL_NOT_SENT_TEXT} {result.bookingRef}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <button type="button" onClick={reset} className={BUTTON_PRIMARY}>
            {OPEN_LABEL}
          </button>
          <button type="button" onClick={close} className={BUTTON_SECONDARY}>
            {DONE_LABEL}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={(event) => void submit(event)} className={`mb-6 flex flex-col gap-4 ${CARD_CLASS}`}>
      {error === '' ? null : (
        <p role="alert" className={NOTICE_CLASS}>
          {error}
        </p>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className={FIELD_LABEL_CLASS}>{NAME_LABEL}</span>
          <input
            type="text"
            autoFocus
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={busy}
            className={FIELD_CLASS}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={FIELD_LABEL_CLASS}>{EMAIL_LABEL}</span>
          <input
            type="email"
            autoComplete="off"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={busy}
            className={FIELD_CLASS}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={FIELD_LABEL_CLASS}>{TYPE_LABEL}</span>
          <select
            value={ticketType}
            onChange={(event) => {
              setTicketType(event.target.value);
              setDay('');
            }}
            disabled={busy}
            className={FIELD_CLASS}
          >
            <option value="" />
            {options.map((option) => (
              <option key={option.slug} value={option.slug}>
                {option.title}
              </option>
            ))}
          </select>
        </label>
        {days === null ? null : (
          <label className="flex flex-col gap-1">
            <span className={FIELD_LABEL_CLASS}>{DAY_LABEL}</span>
            <select value={day} onChange={(event) => setDay(event.target.value)} disabled={busy} className={FIELD_CLASS}>
              <option value="" />
              {days.map((value) => (
                <option key={value} value={value}>
                  {formatShowDay(value)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={busy || !ready} aria-busy={busy} className={BUTTON_PRIMARY}>
          {SUBMIT_LABEL}
        </button>
        <button type="button" onClick={close} disabled={busy} className={BUTTON_SECONDARY}>
          {CANCEL_LABEL}
        </button>
      </div>
    </form>
  );
}
