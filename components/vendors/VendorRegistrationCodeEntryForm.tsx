'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CircleAlert } from 'lucide-react';

import { Button } from '@/components/nos/Button';
import { VendorFormField } from './VendorFormField';
import { useHydrated } from '@/lib/hooks/useHydrated';
import { isVendorRegisterLink, VENDOR_REGISTER_PATH } from '@/lib/vendor-register-gate';

/**
 * F23 (vendor-gated-registration-flow, M4) -- the gate in front of the full registration form.
 * TWO structured fields (business name + 4-digit code), not one free-text field parsed by
 * splitting on a hyphen -- business names can legitimately contain hyphens ("Cape-Town
 * Orchids"), which would make splitting a single string ambiguous. See
 * contracts/golden/vendor-gated-registration-flow-m4/README.md's "Format" section.
 *
 * POSTs to /api/vendors/register/verify-code, which sets an HttpOnly session cookie on
 * success -- this component never sees or handles that artifact. On success it calls
 * router.refresh() so the gated registration page's server component re-evaluates the cookie
 * and swaps in VendorRegisterForm without a document reload (a reload would let hydration wipe
 * anything typed into the new form); a submit alone is never itself the gate. If the refreshed
 * render still shows this form (cookie dropped), the transition ends with this component still
 * mounted and it falls back to the error state so the visitor can retry.
 */

interface VendorRegistrationCodeEntryFormProps {
  initialBusinessName?: string;
  initialCodeId?: string;
}

type Status = 'idle' | 'submitting' | 'refreshing' | 'error';

const GENERIC_ERROR_FALLBACK = 'Something went wrong. Please try again.';

export function VendorRegistrationCodeEntryForm({
  initialBusinessName = '',
  initialCodeId = '',
}: VendorRegistrationCodeEntryFormProps) {
  const hydrated = useHydrated();
  const router = useRouter();
  const [isRefreshing, startRefresh] = useTransition();
  const [businessName, setBusinessName] = useState(initialBusinessName);
  const [codeId, setCodeId] = useState(initialCodeId);
  const [status, setStatus] = useState<Status>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Refresh in flight: still waiting on the server. Refresh ended with this form still mounted:
  // the server render did not accept the session cookie, so fall back to the generic error and
  // re-enable the inputs to retry.
  const busy = status === 'submitting' || (status === 'refreshing' && isRefreshing);
  const refreshFailed = status === 'refreshing' && !isRefreshing;
  const errorText = refreshFailed ? GENERIC_ERROR_FALLBACK : errorMessage;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    await verify();
  }

  async function verify() {
    if (busy) return;

    setStatus('submitting');
    setErrorMessage(null);

    try {
      const res = await fetch('/api/vendors/register/verify-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessName, codeId }),
      });
      const body = (await res.json().catch(() => undefined)) as { ok?: boolean; error?: string } | undefined;

      if (res.ok && body?.ok) {
        // The session cookie is already set by the response above -- refresh so the server
        // component re-checks it and renders the full form. Never render the form from client
        // state alone; the server-side cookie check remains the only gate.
        setStatus('refreshing');
        startRefresh(() => {
          // Leave the link's ?name=&code= so the page decides from the new session alone.
          router.replace(VENDOR_REGISTER_PATH);
          router.refresh();
        });
        return;
      }

      setStatus('error');
      setErrorMessage(body?.error ?? GENERIC_ERROR_FALLBACK);
    } catch {
      setStatus('error');
      setErrorMessage('Failed to reach the server. Please try again.');
    }
  }

  // The approval email's link carries ?name=&code=. Opening it checks the code once through the
  // same rate-limited verify endpoint a typed code uses (no separate path, nothing logged); if the
  // check fails the form and its error stay on screen for a retry.
  const autoChecked = useRef(false);
  const fromLink = isVendorRegisterLink(initialBusinessName, initialCodeId);
  useEffect(() => {
    if (!hydrated || autoChecked.current) return;
    if (!fromLink) return;
    autoChecked.current = true;
    void verify();
    // verify closes over the initial values only; it runs once, guarded by the ref above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  // The page hero can fill a phone's first screen, so an error below it would go unseen: bring
  // the message into view and focus it whenever a new one appears.
  const errorRef = useRef<HTMLParagraphElement>(null);
  const showError = (status === 'error' || refreshFailed) && Boolean(errorText);
  useEffect(() => {
    if (!showError) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    errorRef.current?.scrollIntoView?.({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
    errorRef.current?.focus({ preventScroll: true });
  }, [showError, errorText]);

  const disabled = busy;

  return (
    <form method="post" onSubmit={handleSubmit} className="space-y-6" noValidate>
      {fromLink && busy ? (
        <p role="status" className="font-sans text-[16px] font-medium text-ink">
          Checking your code…
        </p>
      ) : null}

      <p className="font-sans text-[16px] leading-relaxed text-ink">
        Enter your business name and the 4-digit code from your approval email to continue to
        the full registration form.
      </p>

      {showError ? (
        <p
          ref={errorRef}
          tabIndex={-1}
          role="alert"
          className="flex items-start gap-2 rounded-sm border-2 border-[var(--status-error)] p-4 font-sans text-[16px] font-medium text-[var(--status-error)] outline-none"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{errorText}</span>
        </p>
      ) : null}

      <VendorFormField
        fieldKey="code-entry-business-name"
        label="Business name"
        htmlType="text"
        value={businessName}
        onChange={setBusinessName}
        disabled={disabled || !hydrated}
        required
        maxLength={200}
        hint="Type your business name the way it appears on your approval email."
      />

      <div className="space-y-1.5">
        <label htmlFor="vendor-register-code-entry-code" className="nos-form-label">
          4-digit code
        </label>
        <input
          id="vendor-register-code-entry-code"
          name="codeId"
          type="text"
          inputMode="numeric"
          pattern="\d{4}"
          maxLength={4}
          required
          value={codeId}
          onChange={(e) => setCodeId(e.target.value.replace(/\D/g, '').slice(0, 4))}
          disabled={disabled || !hydrated}
          placeholder="0000"
          className="w-full rounded-sm border border-muted bg-ivory px-3.5 py-2.5 font-sans text-[15px] tracking-[0.3em] text-ink placeholder:text-muted outline-none transition-colors focus:border-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60"
        />
      </div>

      <Button type="submit" disabled={disabled || !hydrated}>
        {disabled ? 'Checking…' : 'Continue'}
      </Button>

      <p className="font-sans text-[16px] leading-relaxed text-ink">
        Cannot find your code, or it is not working?{' '}
        <Link href="/national-show/contact" className="underline underline-offset-4 text-primary-800">
          Contact the show office
        </Link>
        .
      </p>
    </form>
  );
}
