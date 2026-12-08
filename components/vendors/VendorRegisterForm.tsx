'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  buildVendorRegistrationPayload,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import {
  describeVendorRegistrationResponse,
  type VendorRegisterResponseDescription,
} from '@/lib/vendor-register-response';
import { LeadEvent } from '@/components/analytics/FunnelEvents';
import { validateVendorRegisterFormClientSide } from '@/lib/vendor-register-form-validation';
import {
  placeVendorRegisterErrors,
  withoutEditedFields,
} from '@/lib/vendor-register-field-errors';
import { INITIAL_STATE } from '@/lib/vendor-register-form-initial-state';
import { VendorFieldErrorsContext } from './VendorFieldErrorsContext';
import { VendorContactFieldset } from './VendorContactFieldset';
import { VendorCategoryFieldset } from './VendorCategoryFieldset';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { VendorBoothFieldset } from './VendorBoothFieldset';
import { VendorStorageFieldset } from './VendorStorageFieldset';
import { VendorWasteFieldset } from './VendorWasteFieldset';
import { VendorMarketingFieldset } from './VendorMarketingFieldset';
import { VendorPaymentFieldset } from './VendorPaymentFieldset';
import { VendorDeclarationFieldset } from './VendorDeclarationFieldset';
import { VendorRegisterStatusBanner } from './VendorRegisterStatusBanner';
import { VendorRegisterSuccess } from './VendorRegisterSuccess';

type Status = 'idle' | 'submitting' | 'success' | 'error';

// F23 (vendor-gated-registration-flow, M4) -- no vendor-typed token/code is threaded through
// this component any more. Gating now happens entirely via the internal, HttpOnly-cookie-
// delivered session artifact (minted by POST /api/vendors/register/verify-code): the gated
// registration page only renders this component once that cookie already verifies
// server-side, and POST /api/vendors/register re-verifies that same cookie itself -- never a
// body field the browser controls.
const subscribeNever = () => () => {};

const NO_FIELD_ERRORS: ReadonlyMap<string, string> = new Map();
const NO_EDITED_KEYS: ReadonlySet<string> = new Set();

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

interface VendorRegisterFormProps {
  /** Business name from the verified application document; the field stays editable. */
  initialBusinessName?: string;
  /** Per-size stand prices resolved on the server; null or absent shows sizes without prices. */
  standPrices?: VendorStandPriceQuote[] | null;
}

export function VendorRegisterForm({
  initialBusinessName,
  standPrices,
}: VendorRegisterFormProps = {}) {
  const [state, setState] = useState<VendorRegisterFormState>({
    ...INITIAL_STATE,
    businessName: initialBusinessName ?? '',
  });
  const [hp, setHp] = useState(''); // honeypot -- never sent to the API
  const [status, setStatus] = useState<Status>('idle');
  const [descriptor, setDescriptor] = useState<VendorRegisterResponseDescription | null>(null);
  const bannerRef = useRef<HTMLDivElement>(null);
  // Submit stays disabled until React has attached the onSubmit handler, so a pre-hydration
  // submit can never fall through to a native form submission.
  const hydrated = useSyncExternalStore(subscribeNever, () => true, () => false);

  // Fields edited since the current error list arrived. Tied to that list, so every new submit
  // result starts with nothing edited.
  const [edited, setEdited] = useState<{
    for: VendorRegisterResponseDescription | null;
    keys: ReadonlySet<string>;
  }>({ for: null, keys: NO_EDITED_KEYS });

  // A field is marked while the current error list reports it and the vendor has not edited it
  // since; the summary keeps listing the error until the next submit.
  const fieldErrors = useMemo(
    () =>
      descriptor?.kind === 'validation-error'
        ? withoutEditedFields(
            placeVendorRegisterErrors(descriptor.fieldErrors).placed,
            edited.for === descriptor ? edited.keys : NO_EDITED_KEYS,
          )
        : NO_FIELD_ERRORS,
    [descriptor, edited],
  );

  // The form runs to 30+ fields -- long enough that a banner rendered above the fieldsets is
  // off-screen for anyone submitting from the bottom. Without this, a real validation error
  // (or network failure) reads as "the button did nothing."
  useEffect(() => {
    if (descriptor && descriptor.kind !== 'success') {
      const reduceMotion = window.matchMedia(REDUCED_MOTION_QUERY).matches;
      bannerRef.current?.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'center',
      });
      bannerRef.current?.focus({ preventScroll: true });
    }
  }, [descriptor]);

  const handleFieldChange: VendorRegisterFieldChangeHandler = (key, value) => {
    setState((prev) => ({ ...prev, [key]: value }));
    setEdited((prev) => {
      const keys = new Set(prev.for === descriptor ? prev.keys : NO_EDITED_KEYS);
      keys.add(key);
      return { for: descriptor, keys };
    });
  };

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (status === 'submitting') return;

    if (hp.trim() !== '') {
      setStatus('error');
      setDescriptor({ kind: 'error', message: 'Something went wrong. Please try again.' });
      return;
    }

    const clientErrors = validateVendorRegisterFormClientSide(state);
    if (clientErrors.length > 0) {
      setStatus('error');
      setDescriptor({
        kind: 'validation-error',
        message: 'Please check the highlighted fields.',
        fieldErrors: clientErrors,
      });
      return;
    }

    setStatus('submitting');
    setDescriptor(null);

    try {
      const res = await fetch('/api/vendors/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildVendorRegistrationPayload(state) as Record<string, unknown>),
      });
      const body = await res.json().catch(() => undefined);
      const result = describeVendorRegistrationResponse(res.status, body);
      setDescriptor(result);
      setStatus(result.kind === 'success' ? 'success' : 'error');
    } catch {
      setDescriptor(describeVendorRegistrationResponse(0, undefined));
      setStatus('error');
    }
  }

  if (status === 'success' && descriptor?.kind === 'success') {
    return (
      <>
        <LeadEvent form="vendor_register" />
        <VendorRegisterSuccess descriptor={descriptor} />
      </>
    );
  }

  const disabled = status === 'submitting';

  return (
    <form method="post" onSubmit={handleSubmit} className="space-y-10 sm:space-y-12" noValidate>
      {descriptor ? (
        <div ref={bannerRef} tabIndex={-1}>
          <VendorRegisterStatusBanner descriptor={descriptor} />
        </div>
      ) : null}

      <VendorFieldErrorsContext.Provider value={fieldErrors}>
        <VendorContactFieldset state={state} onFieldChange={handleFieldChange} disabled={disabled} />
        <VendorCategoryFieldset state={state} onFieldChange={handleFieldChange} disabled={disabled} />
        <VendorBoothFieldset
          state={state}
          onFieldChange={handleFieldChange}
          disabled={disabled}
          standPrices={standPrices}
        />
        <VendorStorageFieldset state={state} onFieldChange={handleFieldChange} disabled={disabled} />
        <VendorWasteFieldset state={state} onFieldChange={handleFieldChange} disabled={disabled} />
        <VendorMarketingFieldset state={state} onFieldChange={handleFieldChange} disabled={disabled} />
        <VendorPaymentFieldset state={state} onFieldChange={handleFieldChange} disabled={disabled} />
        <VendorDeclarationFieldset state={state} onFieldChange={handleFieldChange} disabled={disabled} />
      </VendorFieldErrorsContext.Provider>

      {/* Honeypot -- visually hidden, tab-unreachable, aria-hidden. Mirrors ContactForm.tsx. */}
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

      <button
        type="submit"
        disabled={disabled || !hydrated}
        className="rounded-sm bg-accent px-5 py-2.5 font-sans text-[14px] font-medium text-ink hover:bg-accent-soft transition-colors disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]"
      >
        {status === 'submitting' ? 'Submitting…' : 'Submit registration'}
      </button>
    </form>
  );
}
