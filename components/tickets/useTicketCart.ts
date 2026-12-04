'use client';

// Cart state, validation and checkout submit for TicketPurchaseForm: one line per ticket type,
// each with its quantity and (for a day product) its chosen day shared by that line's tickets.
// One type is the one-line case of the same hook.
import { useRef, useState } from 'react';

import type { CheckoutLineItemInput } from '@/app/api/tickets/checkout/route';
import {
  attemptAfterResponse,
  buildLineItemsFromCart,
  cartItemCount,
  computeCartTotal,
  CART_MAX_LINE_ITEMS,
  failedSlugsFromKeys,
  resolveIdempotencyKey,
  type CartAttendee,
} from '@/lib/cart';
import { CURRENT_TERMS_VERSIONS } from '@/lib/checkout-terms';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import {
  nextBlurErrors,
  visibleFieldErrors,
} from '@/components/tickets/blurValidation';
import { emptyAttendee, keepFlagged, validateAttendees } from '@/components/tickets/cartValidation';
import {
  attendeeRowKey,
  type AttendeeFieldErrors,
} from '@/components/tickets/CartAttendeeFields';
import type { TicketTypeCardData } from '@/components/tickets/TicketTypeCard';

export type CheckoutStatus = 'idle' | 'submitting' | 'error';

export interface CheckoutRedirect {
  processUrl: string;
  fields: Record<string, string>;
  // Provider-neutral, server-derived amount (the route's own `amountFormatted`), never read off
  // `fields`, whose keys are each provider's own wire format (PayFast's `amount`, Ozow's
  // `Amount`). See CheckoutRedirectNotice's doc comment.
  amount: string;
  providerId: string;
}

// What one line opens with: the hub's order link carries a quantity and a day per type.
export interface CartInit {
  quantity: number;
  day: string | null;
}

const MIN_QUANTITY = 1;

function resizeRows(rows: CartAttendee[], quantity: number): CartAttendee[] {
  if (quantity <= rows.length) return rows.slice(0, quantity);
  return [...rows, ...Array.from({ length: quantity - rows.length }, emptyAttendee)];
}

function pruneRowErrors(
  errors: AttendeeFieldErrors,
  slug: string,
  rowCount: number
): AttendeeFieldErrors {
  const kept: AttendeeFieldErrors = {};
  for (const [key, value] of Object.entries(errors)) {
    // A slug can be the prefix of another (`vip`, `vip-early`): only `<slug>-<digits>` is this type's.
    const rest = key.startsWith(`${slug}-`) ? key.slice(slug.length + 1) : '';
    const isThisType = /^\d+$/.test(rest);
    if (!isThisType || Number(rest) < rowCount) kept[key] = value;
  }
  return kept;
}

// The attendee rows of the types that take them; a registration type posts its people instead.
function rowTypes(types: TicketTypeCardData[]): TicketTypeCardData[] {
  return types.filter((type) => !type.requiresRegistration);
}

export function useTicketCart(ticketTypes: TicketTypeCardData[], init: Record<string, CartInit>) {
  const [quantities, setQuantities] = useState<Record<string, number>>(() =>
    Object.fromEntries(ticketTypes.map((type) => [type.slug, init[type.slug]?.quantity ?? 0]))
  );
  const [days, setDays] = useState<Record<string, string | null>>(() =>
    Object.fromEntries(ticketTypes.map((type) => [type.slug, init[type.slug]?.day ?? null]))
  );
  const [attendees, setAttendees] = useState<Record<string, CartAttendee[]>>(() =>
    Object.fromEntries(
      ticketTypes.map((type) => [type.slug, resizeRows([], init[type.slug]?.quantity ?? 0)])
    )
  );
  // Submit errors: these feed the form-level summary. Blur errors are inline only (an email left
  // invalid when the field loses focus) and never reach the summary.
  const [attendeeErrors, setAttendeeErrors] = useState<AttendeeFieldErrors>({});
  const [blurErrors, setBlurErrors] = useState<AttendeeFieldErrors>({});
  const [status, setStatus] = useState<CheckoutStatus>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  // The checkout reply's HTTP status when it refused the order; null for validation, network and success.
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  // The ticket types a refusal named (the 409s for sold out and for closed early-bird pricing).
  const [errorTypes, setErrorTypes] = useState<string[]>([]);
  const [redirect, setRedirect] = useState<CheckoutRedirect | null>(null);
  // The last submitted key with the payload it was bound to: the server refuses a key reused for
  // a different order, so any change to the lines (or to what is typed) takes a fresh key. The
  // same payload re-posted keeps its key, so a replay stays idempotent. Never persisted.
  const lastAttempt = useRef<{ key: string; payload: string } | null>(null);

  // Typing can reach 0 (the CTA then shows its hint); the stepper buttons stay within 1..max.
  function setQuantity(slug: string, next: number) {
    const clamped = Math.min(CART_MAX_LINE_ITEMS, Math.max(0, Math.trunc(next)));
    setQuantities((prev) => ({ ...prev, [slug]: clamped }));
    setAttendees((prev) => ({ ...prev, [slug]: resizeRows(prev[slug] ?? [], clamped) }));
    // A removed attendee's errors go with it, so a row added back later starts clean.
    setAttendeeErrors((prev) => pruneRowErrors(prev, slug, clamped));
    setBlurErrors((prev) => pruneRowErrors(prev, slug, clamped));
  }

  function setDay(slug: string, day: string | null) {
    setDays((prev) => ({ ...prev, [slug]: day }));
  }

  function validateCurrent(rows: Record<string, CartAttendee[]>): AttendeeFieldErrors {
    return validateAttendees(rowTypes(ticketTypes), quantities, rows);
  }

  function updateAttendeeField(
    slug: string,
    index: number,
    field: keyof CartAttendee,
    value: string
  ) {
    const nextRows = (attendees[slug] ?? []).map((row, i) =>
      i === index ? { ...row, [field]: value } : row
    );
    const next = { ...attendees, [slug]: nextRows };
    setAttendees(next);
    // After a failed submit, re-validate as the buyer corrects: a fixed field drops its error,
    // and a field that was not already flagged never gains one while typing.
    if (Object.keys(attendeeErrors).length > 0) {
      setAttendeeErrors(keepFlagged(attendeeErrors, validateCurrent(next)));
    }
    if (Object.keys(blurErrors).length > 0) {
      setBlurErrors(keepFlagged(blurErrors, validateCurrent(next)));
    }
  }

  // Blur on an attendee email flags a filled-in invalid address at once; blurring an empty field
  // clears that row's blur error, and "required" stays the submit check's job.
  function blurAttendeeEmail(slug: string, index: number) {
    const key = attendeeRowKey(slug, index);
    setBlurErrors((prev) => nextBlurErrors(prev, attendees[slug] ?? [], index, key));
  }

  // Runs on every submit attempt, ahead of the day check, so one summary covers both.
  function validate(): boolean {
    const rowErrors = validateCurrent(attendees);
    setAttendeeErrors(rowErrors);
    setBlurErrors({});
    return Object.keys(rowErrors).length === 0;
  }

  function buildLineItems(
    registrationItems: Record<string, CheckoutLineItemInput[]>
  ): CheckoutLineItemInput[] {
    return ticketTypes.flatMap((type) => {
      const registered = registrationItems[type.slug];
      if (registered) return registered;
      const day = days[type.slug];
      const quantity = quantities[type.slug] ?? 0;
      const chosenDays =
        type.requiresDaySelection && day ? { [type.slug]: Array<string>(quantity).fill(day) } : {};
      return buildLineItemsFromCart(
        { [type.slug]: quantity },
        { [type.slug]: attendees[type.slug] ?? [] },
        [type.slug],
        chosenDays
      );
    });
  }

  // `registrationItems`: a flagged ticket type posts its registered people instead of the
  // attendee rows, which it does not show.
  async function submit(
    registrationItems: Record<string, CheckoutLineItemInput[]>,
    termsAccepted: boolean
  ) {
    if (status === 'submitting' || cartItemCount(quantities) < MIN_QUANTITY) return;
    // A new attempt clears the last refusal's status, even if client validation stops it below.
    setErrorStatus(null);
    setErrorTypes([]);

    let lineItems: CheckoutLineItemInput[];
    try {
      lineItems = buildLineItems(registrationItems);
    } catch {
      setStatus('error');
      setErrorMessage(
        'Something is off with your ticket selection. Please review your entries and try again.'
      );
      return;
    }

    setStatus('submitting');
    setErrorMessage('');

    const payload = JSON.stringify({
      showId: NATIONAL_SHOW_ID,
      lineItems,
      termsAccepted,
      ...CURRENT_TERMS_VERSIONS,
    });
    const idempotencyKey = resolveIdempotencyKey(lastAttempt.current, payload, () =>
      crypto.randomUUID()
    );
    lastAttempt.current = { key: idempotencyKey, payload };

    try {
      const res = await fetch('/api/tickets/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: payload,
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        ticketTypes?: string[];
        processUrl?: string;
        fields?: Record<string, string>;
        amount?: string;
        providerId?: string;
        reservationExpired?: boolean;
      };
      lastAttempt.current = attemptAfterResponse(
        { key: idempotencyKey, payload },
        res.status,
        data
      );

      if (!res.ok || !data.processUrl || !data.fields || !data.amount || !data.providerId) {
        setStatus('error');
        setErrorStatus(res.ok ? null : res.status);
        setErrorTypes(Array.isArray(data.ticketTypes) ? failedSlugsFromKeys(data.ticketTypes) : []);
        setErrorMessage(data.error ?? 'Failed to start checkout. Please try again.');
        return;
      }

      setRedirect({
        processUrl: data.processUrl,
        fields: data.fields,
        amount: data.amount,
        providerId: data.providerId,
      });
    } catch {
      setStatus('error');
      setErrorMessage('Network error. Please check your connection and try again.');
    }
  }

  return {
    quantities,
    days,
    attendees,
    attendeeErrors,
    // What the fields show: submit errors plus any blur-only email error.
    fieldErrors: visibleFieldErrors(blurErrors, attendeeErrors),
    status,
    errorMessage,
    errorStatus,
    errorTypes,
    redirect,
    estimatedTotal: computeCartTotal(quantities, ticketTypes),
    ticketCount: cartItemCount(quantities),
    setQuantity,
    setDay,
    updateAttendeeField,
    blurAttendeeEmail,
    validate,
    submit,
  };
}
