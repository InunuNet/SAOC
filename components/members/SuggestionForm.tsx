'use client';

// =============================================================
// SAOC — components/members/SuggestionForm.tsx
// Client Component — Members Portal suggestion/feature-request box.
// Deliberately NOT a member account form: no auth, no journal access,
// just name/email/suggestion. Mirrors components/contact/ContactForm.tsx
// field-for-field (labels, states, honeypot, validation) and reuses the
// SAME /api/contact endpoint + contactSubmissions collection, marking
// each submission via a fixed `subject` value rather than adding a new
// collection or API route.
// =============================================================

import { useEffect, useRef, useState } from 'react';

import { TicketFieldAlert } from '@/components/tickets/TicketFormField';
import { FormErrorAlert } from '@/components/ui/FormErrorAlert';
import { useHydrated } from '@/lib/hooks/useHydrated';

type Status = 'idle' | 'submitting' | 'success' | 'error';

const SUGGESTION_SUBJECT = 'Members Portal suggestion';
const HINT_ID = 'msf-message-hint';
const FORM_ERROR_ID = 'msf-form-error';
const MIN_MESSAGE_LENGTH = 10;
// The API's own email test (app/api/contact/route.ts).
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type FieldKey = 'name' | 'email' | 'message';
type FieldErrors = Partial<Record<FieldKey, string>>;

// DOM order: the first invalid field takes focus.
const FIELD_ORDER: FieldKey[] = ['name', 'email', 'message'];

function validate(values: Record<FieldKey, string>): FieldErrors {
  const errors: FieldErrors = {};
  if (values.name.trim() === '') errors.name = 'Required';
  if (values.email.trim() === '') errors.email = 'Required';
  else if (!EMAIL_PATTERN.test(values.email.trim())) errors.email = 'Enter a valid email';
  if (values.message.trim().length < MIN_MESSAGE_LENGTH) {
    errors.message = 'Please write a suggestion of at least 10 characters.';
  }
  return errors;
}

export function SuggestionForm() {
  const hydrated = useHydrated();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [hp, setHp] = useState(''); // honeypot — never sent to the API
  const [status, setStatus] = useState<Status>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const successHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (status === 'success') successHeading.current?.focus();
  }, [status]);

  function clearFieldError(key: FieldKey) {
    setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (status === 'submitting') return;

    // 1. Honeypot — if filled, a bot did it. Show generic error, DO NOT call the API.
    setFieldErrors({});
    if (hp.trim() !== '') {
      setStatus('error');
      setErrorMessage('Something went wrong. Please try again.');
      return;
    }

    // 2. Client guard mirrors the API (cheap UX, API is still source of truth)
    const errors = validate({ name, email, message });
    const firstInvalid = FIELD_ORDER.find((key) => errors[key]);
    if (firstInvalid) {
      setStatus('idle');
      setErrorMessage('');
      setFieldErrors(errors);
      document.getElementById(`msf-${firstInvalid}`)?.focus();
      return;
    }

    setStatus('submitting');
    setErrorMessage('');

    try {
      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, subject: SUGGESTION_SUBJECT, message }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setStatus('error');
        setErrorMessage(data?.error ?? 'Failed to submit. Please try again.');
        return;
      }

      setStatus('success');
    } catch {
      setStatus('error');
      setErrorMessage('Network error. Please check your connection and try again.');
    }
  }

  if (status === 'success') {
    return (
      <div role="status" aria-live="polite">
        <div className="border border-rule bg-parchment p-8">
          <h3
            ref={successHeading}
            tabIndex={-1}
            className="font-serif font-normal text-[22px] text-ink outline-none"
          >
            Thank you
          </h3>
          <p className="mt-3 font-sans text-[16px] leading-[1.55] text-ink/80">
            Your suggestion has reached the SAOC secretariat. We&apos;ll take it into account as
            the Members Portal is built.
          </p>
        </div>
      </div>
    );
  }

  const inputClass =
    'w-full rounded-sm border border-muted bg-ivory px-3.5 py-2.5 font-sans text-[16px] text-ink placeholder:text-muted outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] transition-colors disabled:opacity-60 aria-invalid:border-error';
  const labelClass = 'font-mono text-[12px] uppercase tracking-[0.18em] text-muted';

  return (
    <form method="post" onSubmit={handleSubmit} className="space-y-5" noValidate>
      {/* Name */}
      <div className="space-y-1.5">
        <label htmlFor="msf-name" className={labelClass}>
          Name
        </label>
        <input
          id="msf-name"
          type="text"
          name="name"
          autoComplete="name"
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            clearFieldError('name');
          }}
          disabled={status === 'submitting'}
          placeholder="Your name"
          className={inputClass}
          aria-invalid={fieldErrors.name ? 'true' : undefined}
          aria-describedby={fieldErrors.name ? 'msf-name-error' : undefined}
        />
        {fieldErrors.name ? (
          <TicketFieldAlert id="msf-name-error">{fieldErrors.name}</TicketFieldAlert>
        ) : null}
      </div>

      {/* Email */}
      <div className="space-y-1.5">
        <label htmlFor="msf-email" className={labelClass}>
          Email address
        </label>
        <input
          id="msf-email"
          type="email"
          name="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            clearFieldError('email');
          }}
          disabled={status === 'submitting'}
          placeholder="your@email.co.za"
          className={inputClass}
          aria-invalid={fieldErrors.email ? 'true' : undefined}
          aria-describedby={fieldErrors.email ? 'msf-email-error' : undefined}
        />
        {fieldErrors.email ? (
          <TicketFieldAlert id="msf-email-error">{fieldErrors.email}</TicketFieldAlert>
        ) : null}
      </div>

      {/* Suggestion */}
      <div className="space-y-1.5">
        <label htmlFor="msf-message" className={labelClass}>
          Your suggestion
        </label>
        <textarea
          id="msf-message"
          name="message"
          required
          minLength={10}
          rows={5}
          aria-describedby={fieldErrors.message ? `${HINT_ID} msf-message-error` : HINT_ID}
          aria-invalid={fieldErrors.message ? 'true' : undefined}
          value={message}
          onChange={(e) => {
            setMessage(e.target.value);
            clearFieldError('message');
          }}
          disabled={status === 'submitting'}
          placeholder="What would you want the Members Portal to do?"
          className={`${inputClass} resize-y`}
        />
        <p id={HINT_ID} className="font-mono text-[11px] text-muted">
          Minimum 10 characters.
        </p>
        {fieldErrors.message ? (
          <TicketFieldAlert id="msf-message-error">{fieldErrors.message}</TicketFieldAlert>
        ) : null}
      </div>

      {/* Honeypot — visually hidden, tab-unreachable, aria-hidden */}
      <div className="hidden" aria-hidden="true">
        <label>
          Leave this field empty
          <input
            type="text"
            name="_hp"
            tabIndex={-1}
            autoComplete="off"
            value={hp}
            onChange={(e) => setHp(e.target.value)}
          />
        </label>
      </div>

      {/* Inline error */}
      {status === 'error' && errorMessage ? (
        <FormErrorAlert id={FORM_ERROR_ID}>{errorMessage}</FormErrorAlert>
      ) : null}

      <button
        type="submit"
        disabled={status === 'submitting' || !hydrated}
        className="inline-flex min-h-11 items-center rounded-sm bg-accent px-5 py-2.5 font-sans text-[14px] font-medium text-ink hover:bg-accent-soft transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {status === 'submitting' ? 'Sending…' : 'Send suggestion'}
      </button>
    </form>
  );
}
