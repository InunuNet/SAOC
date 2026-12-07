'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';

import { TICKET_ITEM_ID } from '@/components/analytics/FunnelEvents';
import { useAnalytics } from '@/components/analytics/useAnalytics';
import { formatRand } from '@/components/nos/cheapest-admission';
import {
  attendeeRowKey,
  CartAttendeeFields,
  type AttendeeFieldErrors,
} from '@/components/tickets/CartAttendeeFields';
import {
  CheckoutErrorSummary,
  type CheckoutErrorEntry,
} from '@/components/tickets/CheckoutErrorSummary';
import { CheckoutTermsConsent, TERMS_CHECKBOX_ID } from '@/components/tickets/CheckoutTermsConsent';
import { CheckoutRedirectNotice } from '@/components/tickets/CheckoutRedirectNotice';
import { RegistrationSection } from '@/components/tickets/RegistrationSection';
import { summaryEntriesFor } from '@/components/tickets/registrationDraft';
import { TicketFieldAlert } from '@/components/tickets/TicketFormField';
import type { TicketTypeCardData } from '@/components/tickets/TicketTypeCard';
import { useRegistrationForms } from '@/components/tickets/useRegistrationForm';
import { useTicketCart, type CartInit } from '@/components/tickets/useTicketCart';
import { ArrowIcon, MinusIcon, PlusIcon } from '@/components/tickets/keepsake/parts';
import { CHECKOUT_DAY_EVENT } from '@/components/tickets/keepsake/checkout-day';
import { DayCount, DayCountNote, hasDayCountLine } from '@/components/tickets/keepsake/DayCount';
import { isDayClosed } from '@/components/tickets/keepsake/days';
import type { KeepsakeDay } from '@/components/tickets/keepsake/types';
import type { CheckoutLineItemInput } from '@/app/api/tickets/checkout/route';
import { GA_PAYMENT_TYPE } from '@/lib/analytics/sanitise';
import { CART_MAX_LINE_ITEMS, MAX_TICKETS_PER_BOOKING } from '@/lib/cart';
import { TERMS_NOT_ACCEPTED_ERROR } from '@/lib/checkout-terms';
import { registrationAttendee, type RegistrationPerson } from '@/lib/registration';
import { TICKET_COPY } from '@/lib/data/ticket-presentation';
import { formatShowDay, formatShowDayShort } from '@/lib/show-day-format';
import { useHydrated } from '@/lib/hooks/useHydrated';

// The CTA stays enabled at quantity 0; a click there fills the hint and moves focus to it.
// It also stays enabled with no day chosen (r45b): a click shows the picker's required-field error,
// which joins the error summary with the attendee errors; the summary takes focus.
const BUY_HINT_ID = 'ticket-buy-hint';
const SUMMARY_ID = 'checkout-error-summary';
// Existing string: the vendor forms' summary heading (humaniseFieldError()'s own fallback sentence).
const SUMMARY_HEADING = 'Please check the highlighted fields.';
const MIN_QUANTITY = 1;
const DAY_GROUP = 'checkout-day';
const HTTP_CONFLICT = 409;

interface TicketPurchaseFormProps {
  // One type is the one-line deep link (`/tickets/[slug]`); several are a hub order.
  ticketTypes: TicketTypeCardData[];
  showDays: string[];
  // A type with its own bookable days (a product can exclude some) overrides `showDays`.
  showDaysBySlug?: Record<string, string[]>;
  // The one-type link opens with its quantity (and day) chosen.
  initialQuantity?: number;
  initialDay?: string | null;
  // A hub order opens with each line's quantity and day from the order link.
  initialLines?: Record<string, CartInit>;
  // A day product's per-day counts by slug, read server-side from the hub's own loader (rLC, r45 P3).
  dayCountsBySlug?: Record<string, KeepsakeDay[]>;
  showProvisional?: boolean;
  // One ticket per order (the hidden Speakers Partner ticket): no quantity stepper is shown.
  fixedQuantity?: boolean;
  // A multi-line order shows each line's summary card at the head of its own section: card, then
  // stepper, then attendees (NOS Design TH-R1, ruling 2). A line without one keeps its heading.
  lineSummaries?: Record<string, ReactNode>;
}

interface SummaryInput {
  dayInvalid: (slug: string) => boolean;
  termsInvalid: boolean;
  ticketTypes: TicketTypeCardData[];
  quantities: Record<string, number>;
  errors: AttendeeFieldErrors;
  // A flagged ticket type lists the registration forms' errors instead of attendee rows.
  registrationEntries: (type: TicketTypeCardData) => CheckoutErrorEntry[];
}

function dayGroupId(slug: string, multi: boolean): string {
  return multi ? `${DAY_GROUP}-${slug}` : DAY_GROUP;
}

// Entries in DOM order, line by line: the day, then each attendee's name and email errors.
function summaryEntries(input: SummaryInput): CheckoutErrorEntry[] {
  const { dayInvalid, termsInvalid, ticketTypes, quantities, errors, registrationEntries } = input;
  const multi = ticketTypes.length > 1;
  const entries: CheckoutErrorEntry[] = [];
  for (const ticketType of ticketTypes) {
    if (dayInvalid(ticketType.slug)) {
      const id = dayGroupId(ticketType.slug, multi);
      entries.push({
        key: id,
        message: multi ? `${ticketType.name}: ${TICKET_COPY.chooseDay}` : TICKET_COPY.chooseDay,
        target: `#${id} input:not(:disabled)`,
      });
    }
    if (ticketType.requiresRegistration) {
      entries.push(...registrationEntries(ticketType));
      continue;
    }
    const quantity = quantities[ticketType.slug] ?? 0;
    for (let index = 0; index < quantity; index += 1) {
      const rowKey = attendeeRowKey(ticketType.slug, index);
      // With several attendees the row label keeps each entry distinct.
      const prefix = quantity > 1 || multi ? `Attendee ${index + 1}, ${ticketType.name}: ` : '';
      for (const field of ['name', 'email'] as const) {
        const message = errors[rowKey]?.[field];
        if (!message) continue;
        const id = `attendee-${rowKey}-${field}`;
        entries.push({ key: id, message: `${prefix}${message}`, target: `#${id}` });
      }
    }
  }
  if (termsInvalid) {
    entries.push({
      key: TERMS_CHECKBOX_ID,
      message: TERMS_NOT_ACCEPTED_ERROR,
      target: `#${TERMS_CHECKBOX_ID}`,
    });
  }
  return entries;
}

// focus() alone can leave the summary's last pixel clipped under the viewport edge; centring it keeps
// it fully in view and clear of the sticky stack, as the field links do.
function focusSummary(summary: HTMLDivElement | null) {
  summary?.focus();
  summary?.scrollIntoView({ block: 'center' });
}

function startQuantity(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return MIN_QUANTITY;
  return Math.min(CART_MAX_LINE_ITEMS, Math.max(MIN_QUANTITY, Math.trunc(requested)));
}

// One registered line item per attendee: the checkout route derives the attendee name and email
// from the registration itself and ignores what is sent here.
function registrationLineItems(
  slug: string,
  people: RegistrationPerson[]
): CheckoutLineItemInput[] {
  return people.map((person) => ({
    ticketType: slug,
    ...registrationAttendee(person),
    registration: person,
  }));
}

// A day product opens on the day the link named, else with no day chosen (r45b: never a default).
function startDay(
  type: TicketTypeCardData,
  showDays: string[],
  requested: string | null | undefined
): string | null {
  if (!type.requiresDaySelection) return null;
  return requested && showDays.includes(requested) ? requested : null;
}

// The cancellation schedule of every line, each sentence once.
function unionTerms(types: TicketTypeCardData[]): string[] | null {
  const lines = types.flatMap((type) => type.cancellationTerms ?? []);
  const unique = [...new Set(lines)];
  return unique.length > 0 ? unique : null;
}

export function TicketPurchaseForm({
  ticketTypes,
  showDays,
  showDaysBySlug = {},
  initialQuantity,
  initialDay,
  initialLines,
  dayCountsBySlug = {},
  showProvisional = false,
  fixedQuantity = false,
  lineSummaries,
}: TicketPurchaseFormProps) {
  const hydrated = useHydrated();
  const multi = ticketTypes.length > 1;
  const daysOf = (type: TicketTypeCardData) => showDaysBySlug[type.slug] ?? showDays;
  const [cartInit] = useState<Record<string, CartInit>>(() =>
    Object.fromEntries(
      ticketTypes.map((type, index) => {
        const line = initialLines?.[type.slug];
        const requestedDay = line ? line.day : index === 0 ? initialDay : null;
        return [
          type.slug,
          {
            quantity: startQuantity(
              line ? line.quantity : index === 0 ? initialQuantity : undefined
            ),
            day: startDay(type, daysOf(type), requestedDay),
          },
        ];
      })
    )
  );
  const cart = useTicketCart(ticketTypes, cartInit);
  const flaggedTypes = ticketTypes.filter((type) => type.requiresRegistration);
  const registration = useRegistrationForms(
    flaggedTypes.map((type) => ({ slug: type.slug, count: cart.quantities[type.slug] ?? 0 }))
  );
  const scopedRegistration = flaggedTypes.length > 1;
  const hintRef = useRef<HTMLParagraphElement>(null);
  const [hintRequested, setHintRequested] = useState(false);
  const hintVisible = hintRequested && cart.ticketCount < MIN_QUANTITY;
  const dayGroupRef = useRef<HTMLFieldSetElement>(null);
  const [dayRequested, setDayRequested] = useState(false);
  // Only a day product that is being bought has a day field to flag; derived on every render, so it
  // clears as soon as the day is chosen or the line is emptied.
  const dayInvalid = (slug: string) =>
    dayRequested &&
    cart.days[slug] === null &&
    (cart.quantities[slug] ?? 0) > 0 &&
    ticketTypes.some((type) => type.slug === slug && type.requiresDaySelection);
  const summaryRef = useRef<HTMLDivElement>(null);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [termsRequested, setTermsRequested] = useState(false);
  const termsInvalid = termsRequested && !termsAccepted;

  // A 409 for a chosen day may mean that day sold out between load and submit. The counts are
  // re-read (router.refresh re-runs the page's hub loader); if the day that was submitted is now
  // closed the server's own text is shown at the day group, else it stays the form-level alert.
  // Each submit's 409 is judged once, for the day that submit carried. Only the one-line deep link
  // does this: with several lines the failure stays form-level.
  const raceType = !multi && ticketTypes[0].requiresDaySelection ? ticketTypes[0] : null;
  const raceDayCounts = raceType ? (dayCountsBySlug[raceType.slug] ?? null) : null;
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [dayError, setDayError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{ day: string; judged: boolean } | null>(null);
  const sawRefresh = useRef(false);
  const raced =
    raceType !== null &&
    cart.errorStatus === HTTP_CONFLICT &&
    submitted !== null &&
    !submitted.judged;

  useEffect(() => {
    if (raced) startRefresh(() => router.refresh());
  }, [raced, router]);

  useEffect(() => {
    if (!raced || submitted === null || raceType === null) return;
    if (refreshing) {
      sawRefresh.current = true;
      return;
    }
    if (!sawRefresh.current) return;
    sawRefresh.current = false;
    setSubmitted({ day: submitted.day, judged: true });
    const count = raceDayCounts?.find((c) => c.day === submitted.day);
    // A buyer who has moved to another day since keeps the error form-level.
    if (cart.days[raceType.slug] !== submitted.day || !count || !isDayClosed(count)) return;
    // The refreshed counts arrive from the server after the render, so this can only be learned here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDayError(cart.errorMessage);
    cart.setDay(raceType.slug, null);
    window.dispatchEvent(
      new CustomEvent(CHECKOUT_DAY_EVENT, { detail: { slug: raceType.slug, day: null } })
    );
    dayGroupRef.current?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus();
  }, [raced, raceType, submitted, refreshing, raceDayCounts, cart]);

  const serverMessage =
    cart.status === 'error' && cart.errorMessage && dayError === null && !raced
      ? cart.errorMessage
      : null;

  useEffect(() => {
    if (serverMessage !== null) focusSummary(summaryRef.current);
  }, [serverMessage]);

  const analytics = useAnalytics();
  const handedToGateway = cart.redirect !== null;
  useEffect(() => {
    if (!handedToGateway) return;
    const lines = ticketTypes
      .filter((type) => (cart.quantities[type.slug] ?? 0) > 0)
      .map((type) => ({
        // The closed item id, never the editor-made slug.
        item_id: TICKET_ITEM_ID,
        quantity: cart.quantities[type.slug] ?? 0,
        price: type.price,
      }));
    if (lines.length === 0) return;
    const checkout = { currency: 'ZAR', value: cart.estimatedTotal, items: lines };
    analytics.track('begin_checkout', checkout);
    analytics.track('add_payment_info', { ...checkout, payment_type: GA_PAYMENT_TYPE });
    // Fires once, when the order is handed to the payment gateway; later edits cannot reach it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handedToGateway]);

  if (cart.redirect) {
    return (
      <CheckoutRedirectNotice
        processUrl={cart.redirect.processUrl}
        fields={cart.redirect.fields}
        amount={cart.redirect.amount}
      />
    );
  }

  function chooseDay(slug: string, day: string) {
    setDayError(null);
    cart.setDay(slug, day);
    window.dispatchEvent(new CustomEvent(CHECKOUT_DAY_EVENT, { detail: { slug, day } }));
  }

  // The most one line can hold: the booking's ceiling less what the other lines already carry.
  function lineMax(slug: string): number {
    const others = cart.ticketCount - (cart.quantities[slug] ?? 0);
    return Math.max(MIN_QUANTITY, Math.min(CART_MAX_LINE_ITEMS, MAX_TICKETS_PER_BOOKING - others));
  }

  // Focus after a failed submit lives here: the summary, which holds the missing day. (r45b used to
  // focus the picker for a missing day; focus the first enabled radio of the day group here to
  // restore that.)
  function focusFailedSubmit() {
    // The summary mounts on this render; focus it once it is in the DOM.
    requestAnimationFrame(() => focusSummary(summaryRef.current));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const taken = ticketTypes.filter((type) => (cart.quantities[type.slug] ?? 0) > 0);
    const dayMissing = taken.some(
      (type) => type.requiresDaySelection && cart.days[type.slug] === null
    );
    // Both run on every attempt, so one summary shows every line's errors.
    const people = registration.validateAll();
    const attendeesValid = cart.validate();
    if (dayMissing) setDayRequested(true);
    if (!termsAccepted) setTermsRequested(true);
    if (dayMissing || !attendeesValid || people === null || !termsAccepted) {
      focusFailedSubmit();
      return;
    }
    if (cart.ticketCount < MIN_QUANTITY) {
      setHintRequested(true);
      hintRef.current?.focus();
      return;
    }
    const raceDay = raceType ? cart.days[raceType.slug] : null;
    if (raceDay !== null) setSubmitted({ day: raceDay, judged: false });
    const registered = Object.fromEntries(
      flaggedTypes
        .filter((type) => people[type.slug])
        .map((type) => [type.slug, registrationLineItems(type.slug, people[type.slug])])
    );
    void cart.submit(registered, termsAccepted);
  }

  const submitting = cart.status === 'submitting';

  return (
    <form
      method="post"
      onSubmit={handleSubmit}
      className="nk-checkout grid max-w-4xl gap-3"
      noValidate
      data-nos-ticket-form=""
    >
      {ticketTypes.map((ticketType) => {
        const slug = ticketType.slug;
        const quantity = cart.quantities[slug] ?? 0;
        const groupId = dayGroupId(slug, multi);
        const dayCounts = dayCountsBySlug[slug] ?? null;
        const isRaceLine = raceType?.slug === slug;
        const invalid = dayInvalid(slug);
        const failedLine = multi && cart.status === 'error' && cart.errorTypes.includes(slug);
        const max = lineMax(slug);
        return (
          <div
            key={slug}
            role={multi ? 'group' : undefined}
            aria-label={multi ? ticketType.name : undefined}
            className={multi ? 'nk-order-line grid' : 'contents'}
          >
            {multi && lineSummaries?.[slug] ? lineSummaries[slug] : null}
            {multi && !lineSummaries?.[slug] ? (
              <h2 className="nk-attendees-title">{ticketType.name}</h2>
            ) : null}
            {failedLine ? <TicketFieldAlert spaced>{cart.errorMessage}</TicketFieldAlert> : null}

            {ticketType.requiresDaySelection ? (
              <fieldset
                ref={isRaceLine ? dayGroupRef : undefined}
                className="days nk-days"
                id={groupId}
                aria-invalid={invalid || (isRaceLine && dayError !== null)}
              >
                <legend>{TICKET_COPY.chooseDay}</legend>
                <div className="nk-days-row">
                  {daysOf(ticketType).map((day) => {
                    const count = dayCounts?.find((c) => c.day === day);
                    const counted = count !== undefined && hasDayCountLine(count, showProvisional);
                    const closed = count !== undefined && isDayClosed(count);
                    const dayClasses = [
                      'nk-day',
                      closed ? 'is-out' : '',
                      count?.state === 'low' ? 'is-low' : '',
                    ]
                      .filter(Boolean)
                      .join(' ');
                    const countId = `${groupId}-count-${day}`;
                    return (
                      <label key={day} className={dayClasses}>
                        <input
                          type="radio"
                          name={groupId}
                          value={day}
                          checked={cart.days[slug] === day}
                          disabled={submitting || closed}
                          aria-label={formatShowDay(day)}
                          aria-describedby={counted ? countId : undefined}
                          onChange={() => chooseDay(slug, day)}
                        />
                        <b>
                          <time dateTime={day}>{formatShowDayShort(day)}</time>
                        </b>
                        {count ? (
                          <DayCount d={count} showProvisional={showProvisional} id={countId} />
                        ) : null}
                      </label>
                    );
                  })}
                </div>
                {invalid ? (
                  <TicketFieldAlert spaced>{TICKET_COPY.chooseDay}</TicketFieldAlert>
                ) : null}
                {isRaceLine && dayError ? (
                  <TicketFieldAlert spaced>{dayError}</TicketFieldAlert>
                ) : null}
                {dayCounts ? (
                  <DayCountNote days={dayCounts} showProvisional={showProvisional} />
                ) : null}
              </fieldset>
            ) : null}

            {fixedQuantity ? null : (
              <div className="nk-field">
                <label
                  htmlFor={`ticket-quantity${multi ? `-${slug}` : ''}`}
                  className="nk-field-label"
                >
                  {TICKET_COPY.numberOfTickets}
                </label>
                <div
                  className="nk-qty gap-2 p-1.5"
                  role="group"
                  aria-label={`${ticketType.name} ${TICKET_COPY.stepperLabelSuffix}`}
                >
                  <button
                    type="button"
                    aria-label={TICKET_COPY.fewer}
                    disabled={submitting || quantity <= MIN_QUANTITY}
                    onClick={() => cart.setQuantity(slug, quantity - 1)}
                    className="flex items-center justify-center"
                  >
                    <MinusIcon />
                  </button>
                  <input
                    id={`ticket-quantity${multi ? `-${slug}` : ''}`}
                    type="number"
                    inputMode="numeric"
                    min={MIN_QUANTITY}
                    max={max}
                    step={1}
                    value={quantity}
                    style={{ fontSize: 20 }}
                    disabled={submitting}
                    onChange={(e) => {
                      const parsed = Number.parseInt(e.target.value, 10);
                      cart.setQuantity(slug, Number.isNaN(parsed) ? 0 : Math.min(parsed, max));
                    }}
                  />
                  <button
                    type="button"
                    aria-label={TICKET_COPY.more}
                    disabled={submitting || quantity >= max}
                    onClick={() => cart.setQuantity(slug, quantity + 1)}
                    className="flex items-center justify-center"
                  >
                    <PlusIcon />
                  </button>
                </div>
              </div>
            )}

            {ticketType.requiresRegistration ? (
              <RegistrationSection
                form={registration.formFor({ slug, count: quantity })}
                ticketSlug={slug}
                disabled={submitting}
                scope={scopedRegistration ? { name: ticketType.name } : undefined}
              />
            ) : (
              <CartAttendeeFields
                ticketTypes={[ticketType]}
                quantities={{ [slug]: quantity }}
                attendeesByType={{ [slug]: cart.attendees[slug] ?? [] }}
                errors={cart.fieldErrors}
                disabled={submitting}
                onAttendeeChange={cart.updateAttendeeField}
                onAttendeeEmailBlur={cart.blurAttendeeEmail}
              />
            )}
          </div>
        );
      })}

      <CheckoutErrorSummary
        id={SUMMARY_ID}
        heading={SUMMARY_HEADING}
        entries={summaryEntries({
          dayInvalid,
          termsInvalid,
          ticketTypes,
          quantities: cart.quantities,
          errors: cart.attendeeErrors,
          registrationEntries: (type) =>
            summaryEntriesFor(
              registration.errorsFor(type.slug).slice(0, cart.quantities[type.slug] ?? 0),
              scopedRegistration ? type.slug : undefined,
              multi ? type.name : undefined
            ),
        })}
        serverMessage={serverMessage}
        summaryRef={summaryRef}
      />
      <CheckoutTermsConsent
        checked={termsAccepted}
        invalid={termsInvalid}
        disabled={submitting}
        onChange={setTermsAccepted}
        cancellationTerms={unionTerms(ticketTypes)}
      />
      <div data-catalogue-total="" className="nk-checkout-total">
        <p aria-live="polite" aria-atomic="true">
          Total <strong>{formatRand(cart.estimatedTotal)}</strong>
        </p>
        <button
          type="submit"
          className="nk-btn nk-cta"
          disabled={submitting || !hydrated}
          aria-describedby={BUY_HINT_ID}
        >
          {submitting ? (
            'Redirecting…'
          ) : (
            <>
              {TICKET_COPY.continuePayment}
              <ArrowIcon />
            </>
          )}
        </button>
      </div>
      <p className="nk-policy">
        <Link href="/refunds">Refunds</Link> <span aria-hidden="true">·</span> <Link href="/privacy">Privacy</Link>
      </p>
      <p
        id={BUY_HINT_ID}
        ref={hintRef}
        tabIndex={-1}
        data-buy-hint=""
        role="status"
        className="nk-hint"
      >
        {hintVisible ? TICKET_COPY.buyHint : ''}
      </p>
    </form>
  );
}
