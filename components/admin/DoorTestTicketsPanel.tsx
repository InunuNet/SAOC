'use client';

import { useState, type FormEvent } from 'react';

import { BUTTON_PRIMARY, CARD_CLASS, FOCUS_RING } from '@/components/admin/tokens';
import { DOOR_COPY } from '@/components/admin/doorStrings';
import { FormErrorAlert } from '@/components/ui/FormErrorAlert';
import { TICKET_COPY } from '@/lib/data/ticket-presentation';

const ENDPOINT = '/api/admin/checkin-testing/tickets';
// WORDING GAP (offline-door-checkin spec T4/W8): the issuing form has no approved wording yet.
// Every printed word is an existing shipped label: "Door scanner" (admin nav), "Name" and "Email"
// (admin tables), "Ticket type" (admin tables), "Send message" (contact form) and "Failed to save.
// Please try again." (the testing switch). No caption, no confirmation, no success sentence, no
// "add another recipient" control (it has no shipped label): one recipient per submission here,
// though the route accepts up to 30.
const CONTROL_LABEL = DOOR_COPY.practiceHeading;
const NAME_LABEL = 'Name';
const EMAIL_LABEL = 'Email';
const TYPE_LABEL = 'Ticket type';
// The date field reuses the public checkout's shipped day label (designer F6).
const DAY_LABEL = TICKET_COPY.chooseDay;
const SUBMIT_LABEL = DOOR_COPY.practiceSubmit;
const SAVE_FAILED = 'Failed to save. Please try again.';
const TOO_MANY_ATTEMPTS = 'Too many attempts. Please try again later.';
const TOO_MANY_STATUS = 429;

// Same label and field pattern as TicketVoidControl and CompTicketControl.
const FIELD_LABEL_CLASS = 'font-mono text-[11px] uppercase tracking-[0.12em] text-muted';
const FIELD_CLASS = `h-11 w-full rounded-[2px] border border-rule bg-ivory px-3 font-sans text-[16px] text-ink ${FOCUS_RING}`;
const FIELD_WRAPPER_CLASS = 'flex flex-col gap-1';

export interface DoorTestTicketTypeChoice {
  slug: string;
  name: string;
  requiresDaySelection: boolean;
}

interface DoorTestTicketsPanelProps {
  ticketTypes: DoorTestTicketTypeChoice[];
}

interface IssuedAnswer {
  tickets: Array<{ bookingRef: string; emailSent: boolean }>;
}

function isIssuedAnswer(value: unknown): value is IssuedAnswer {
  if (typeof value !== 'object' || value === null) return false;
  const { tickets } = value as { tickets?: unknown }; // field checked below
  return Array.isArray(tickets);
}

export function DoorTestTicketsPanel({ ticketTypes }: DoorTestTicketsPanelProps) {
  const [ticketType, setTicketType] = useState(ticketTypes[0]?.slug ?? '');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [chosenDay, setChosenDay] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [references, setReferences] = useState<string[]>([]);

  const selected = ticketTypes.find((type) => type.slug === ticketType);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSending(true);
    setError(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ticketType,
          ...(selected?.requiresDaySelection ? { chosenDay } : {}),
          recipients: [{ name, email }],
        }),
      });
      if (res.status === TOO_MANY_STATUS) {
        setError(TOO_MANY_ATTEMPTS);
        return;
      }
      if (!res.ok) throw new Error('Request failed');
      const answer: unknown = await res.json();
      if (!isIssuedAnswer(answer)) throw new Error('Unexpected response');
      setReferences(answer.tickets.map((ticket) => ticket.bookingRef));
      // Designer F7: a second press must not issue a duplicate for the same recipient.
      setName('');
      setEmail('');
    } catch {
      setError(SAVE_FAILED);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className={CARD_CLASS}>
      <h2 className="font-sans text-[15px] text-ink">{CONTROL_LABEL}</h2>
      <form onSubmit={(event) => void submit(event)} className="mt-3 flex flex-col gap-3">
        <label className={FIELD_WRAPPER_CLASS}>
          <span className={FIELD_LABEL_CLASS}>{TYPE_LABEL}</span>
          <select
            value={ticketType}
            disabled={sending}
            onChange={(e) => setTicketType(e.target.value)}
            className={FIELD_CLASS}
          >
            {ticketTypes.map((type) => (
              <option key={type.slug} value={type.slug}>
                {type.name}
              </option>
            ))}
          </select>
        </label>
        {selected?.requiresDaySelection ? (
          <label className={FIELD_WRAPPER_CLASS}>
            <span className={FIELD_LABEL_CLASS}>{DAY_LABEL}</span>
            <input
              type="date"
              required
              value={chosenDay}
              disabled={sending}
              onChange={(e) => setChosenDay(e.target.value)}
              className={FIELD_CLASS}
            />
          </label>
        ) : null}
        <label className={FIELD_WRAPPER_CLASS}>
          <span className={FIELD_LABEL_CLASS}>{NAME_LABEL}</span>
          <input
            type="text"
            required
            value={name}
            disabled={sending}
            onChange={(e) => setName(e.target.value)}
            className={FIELD_CLASS}
          />
        </label>
        <label className={FIELD_WRAPPER_CLASS}>
          <span className={FIELD_LABEL_CLASS}>{EMAIL_LABEL}</span>
          <input
            type="email"
            required
            value={email}
            disabled={sending}
            onChange={(e) => setEmail(e.target.value)}
            className={FIELD_CLASS}
          />
        </label>
        <button type="submit" disabled={sending || ticketType === ''} className={BUTTON_PRIMARY}>
          {SUBMIT_LABEL}
        </button>
      </form>
      <div role="status">
        {references.length > 0 ? (
          <ul className="mt-3 font-mono text-[13px] text-ink">
            {references.map((reference) => (
              <li key={reference}>{reference}</li>
            ))}
          </ul>
        ) : null}
      </div>
      {error ? (
        <div className="mt-3">
          <FormErrorAlert>{error}</FormErrorAlert>
        </div>
      ) : null}
    </section>
  );
}
