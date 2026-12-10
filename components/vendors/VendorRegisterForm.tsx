'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { Button } from '@/components/nos/Button';
import {
  applyVendorRegisterFieldChange,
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
import {
  clearVendorRegisterDraft,
  loadVendorRegisterDraft,
  saveVendorRegisterDraft,
} from '@/lib/vendor-register-draft';
import {
  errorsForStep,
  firstStepWithErrors,
  LAST_VENDOR_REGISTER_STEP_INDEX,
  validateVendorRegisterStep,
  VENDOR_REGISTER_STEPS,
} from '@/lib/vendor-register-steps';
import { needsScrollClearOfBar } from '@/lib/vendor-register-focus-clearance';
import { buildVendorOrderSummary } from '@/lib/vendor-order-summary';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { VendorFieldErrorsContext } from './VendorFieldErrorsContext';
import { VendorOrderSummaryBar } from './VendorOrderSummary';
import { VendorRegisterProgress } from './VendorRegisterProgress';
import { VendorRegisterUiContext } from './VendorRegisterUiContext';
import { VendorRegisterStatusBanner } from './VendorRegisterStatusBanner';
import { VendorRegisterStepPanels } from './VendorRegisterStepPanels';
import { VendorRegisterSuccess } from './VendorRegisterSuccess';
import { VendorSessionReentryPanel } from './VendorSessionReentryPanel';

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

// A focused control scrolls into view clear of the sticky total bar (WCAG 2.4.11).
const CLEAR_OF_TOTAL_BAR_CLASS = '[&_:is(input,select,textarea,button,a,summary)]:scroll-mb-[86px]';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

interface VendorRegisterFormProps {
  /** Business name from the verified application document; the field stays editable. */
  initialBusinessName?: string;
  /** Per-size stand prices resolved on the server; null or absent shows sizes without prices. */
  standPrices?: VendorStandPriceQuote[] | null;
  /** Opaque key for this vendor's saved draft (localStorage); empty keeps no draft. */
  draftKey?: string;
  /** Stand size the vendor indicated on the application (single, double or triple). */
  initialBoothSize?: string;
}

/** localStorage, or null where it is missing or blocked (private mode, site data off). */
function browserDraftStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const DRAFT_SAVED_NOTE =
  'Your answers are saved on this device as you go. They are cleared when you submit.';
const REENTRY_VERIFIED_NOTICE =
  'Thank you, your code was accepted. Please choose your photo again.';

export function VendorRegisterForm({
  initialBusinessName,
  standPrices,
  draftKey = '',
  initialBoothSize,
}: VendorRegisterFormProps = {}) {
  const [state, setState] = useState<VendorRegisterFormState>({
    ...INITIAL_STATE,
    businessName: initialBusinessName ?? '',
    boothSize: initialBoothSize ?? INITIAL_STATE.boothSize,
  });
  const [step, setStep] = useState(0);
  const [restored, setRestored] = useState(false);
  const [hp, setHp] = useState(''); // honeypot -- never sent to the API
  const [status, setStatus] = useState<Status>('idle');
  const [descriptor, setDescriptor] = useState<VendorRegisterResponseDescription | null>(null);
  // The 4-hour registration session ended: answers stay, the vendor re-enters the code in place.
  const [sessionExpired, setSessionExpired] = useState(false);
  const [notice, setNotice] = useState('');
  const reentryRef = useRef<HTMLDivElement>(null);
  const pendingSubmit = useRef(false);
  const bannerRef = useRef<HTMLDivElement>(null);
  const focusStepHeading = useRef(false);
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

  const summary = useMemo(() => buildVendorOrderSummary(state, standPrices), [state, standPrices]);

  // The draft is read after mount, never during render, so the server and first client render
  // agree. The saved step and fields come back; the terms acceptance never does.
  useEffect(() => {
    const draft = loadVendorRegisterDraft(browserDraftStorage(), draftKey);
    if (draft) {
      // Restoring from localStorage is an external-system read that exists only after mount.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState({
        ...draft.state,
        businessName: draft.state.businessName || (initialBusinessName ?? ''),
      });
      setStep(draft.step);
    }
    setRestored(true);
  }, [draftKey, initialBusinessName]);

  useEffect(() => {
    if (!restored || status === 'success') return;
    saveVendorRegisterDraft(browserDraftStorage(), draftKey, { step, state });
  }, [restored, status, draftKey, step, state]);

  // A step change by Next or Back moves focus to the new step's heading.
  useEffect(() => {
    if (!focusStepHeading.current) return;
    focusStepHeading.current = false;
    document.getElementById(`vendor-register-step-${VENDOR_REGISTER_STEPS[step].id}-heading`)?.focus();
  }, [step]);

  // A step is long enough that a banner above its fields is off-screen for anyone submitting from
  // the bottom. Without this, a real validation error (or network failure) reads as "the button
  // did nothing."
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

  // The re-entry panel sits above the form; bring it into view and focus its heading.
  useEffect(() => {
    if (!sessionExpired) return;
    const reduceMotion = window.matchMedia(REDUCED_MOTION_QUERY).matches;
    reentryRef.current?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
    reentryRef.current?.querySelector<HTMLElement>('input')?.focus({ preventScroll: true });
  }, [sessionExpired]);

  const uiContext = useMemo(
    () => ({ markOptional: true, onSessionExpired: handleUploadSessionExpired }),
    // handleUploadSessionExpired only touches refs and state setters, so it never goes stale.
    [],
  );

  const handleFieldChange: VendorRegisterFieldChangeHandler = (key, value) => {
    setState((prev) => applyVendorRegisterFieldChange(prev, key, value));
    setEdited((prev) => {
      const keys = new Set(prev.for === descriptor ? prev.keys : NO_EDITED_KEYS);
      keys.add(key);
      return { for: descriptor, keys };
    });
  };

  function goToStep(next: number) {
    focusStepHeading.current = true;
    setDescriptor(null);
    setStep(next);
  }

  function handleNext() {
    const errors = validateVendorRegisterStep(state, step);
    if (errors.length > 0) {
      setDescriptor({
        kind: 'validation-error',
        message: 'Please check the highlighted fields.',
        fieldErrors: errors,
      });
      return;
    }
    goToStep(step + 1);
  }

  // Chromium skips scrolling a field that is already partly in view, so nudge one that the
  // sticky total bar would cover.
  function handleFocusClearOfBar(e: React.FocusEvent<HTMLFormElement>) {
    const bar = document.querySelector('[data-vendor-order-summary-bar]');
    const control = e.target;
    if (!bar || bar.contains(control)) return;
    const barTop = bar.getBoundingClientRect().top;
    if (!needsScrollClearOfBar(control.getBoundingClientRect(), barTop)) return;
    const reduceMotion = window.matchMedia(REDUCED_MOTION_QUERY).matches;
    control.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (status === 'submitting') return;
    // Enter on every page but the last is Next; only the last step sends the registration.
    if (step < LAST_VENDOR_REGISTER_STEP_INDEX) {
      handleNext();
      return;
    }

    if (hp.trim() !== '') {
      setStatus('error');
      setDescriptor({ kind: 'error', message: 'Something went wrong. Please try again.' });
      return;
    }

    const clientErrors = validateVendorRegisterFormClientSide(state);
    if (clientErrors.length > 0) {
      setStatus('error');
      setStep(firstStepWithErrors(clientErrors) ?? step);
      setDescriptor({
        kind: 'validation-error',
        message: 'Please check the highlighted fields.',
        fieldErrors: clientErrors,
      });
      return;
    }

    await sendRegistration();
  }

  // POSTs the registration. A 403 means the session ended: nothing is lost, and the re-entry
  // panel asks for the code again, then calls this once more.
  async function sendRegistration() {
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
      if (result.kind === 'success') clearVendorRegisterDraft(browserDraftStorage(), draftKey);
      if (result.kind === 'validation-error') {
        setStep(firstStepWithErrors(result.fieldErrors) ?? step);
      }
      if (result.kind === 'session-expired') {
        pendingSubmit.current = true;
        setSessionExpired(true);
      }
      setDescriptor(result);
      setStatus(result.kind === 'success' ? 'success' : 'error');
    } catch {
      setDescriptor(describeVendorRegistrationResponse(0, undefined));
      setStatus('error');
    }
  }

  // An upload that finds the session ended opens the same panel; nothing is resent afterwards.
  function handleUploadSessionExpired() {
    pendingSubmit.current = false;
    setNotice('');
    setSessionExpired(true);
  }

  function handleReentryVerified() {
    setSessionExpired(false);
    setDescriptor(null);
    if (pendingSubmit.current) {
      pendingSubmit.current = false;
      void sendRegistration();
      return;
    }
    setNotice(REENTRY_VERIFIED_NOTICE);
  }

  const succeeded = status === 'success' && descriptor?.kind === 'success';
  const disabled = status === 'submitting';
  const isLastStep = step === LAST_VENDOR_REGISTER_STEP_INDEX;

  // Only the current step's errors show on it; a message that is not a validation list shows as is.
  const stepDescriptor =
    descriptor?.kind === 'validation-error'
      ? { ...descriptor, fieldErrors: errorsForStep(descriptor.fieldErrors, step) }
      : descriptor;
  const showBanner =
    stepDescriptor !== null &&
    stepDescriptor.kind !== 'success' &&
    stepDescriptor.kind !== 'session-expired' &&
    (stepDescriptor.kind !== 'validation-error' || stepDescriptor.fieldErrors.length > 0);

  return (
    <div>
      {/* Page-level status: mounted empty, so a screen reader announces the message it receives. */}
      <p role="status" aria-live="polite" className="sr-only">
        {succeeded ? descriptor.message : ''}
      </p>

      {succeeded ? (
        <>
          <LeadEvent form="vendor_register" />
          <VendorRegisterSuccess descriptor={descriptor} />
        </>
      ) : (
        <VendorRegisterUiContext.Provider value={uiContext}>
        {sessionExpired ? (
          <div ref={reentryRef} className="mb-8">
            <VendorSessionReentryPanel
              initialBusinessName={state.businessName}
              onVerified={handleReentryVerified}
            />
          </div>
        ) : null}
        <p role="status" aria-live="polite" className="mb-4 font-sans text-[16px] text-ink empty:hidden">
          {notice}
        </p>
        <form
          method="post"
          onSubmit={handleSubmit}
          onFocus={handleFocusClearOfBar}
          className={`space-y-8 ${CLEAR_OF_TOTAL_BAR_CLASS}`}
          noValidate
        >
          <VendorRegisterProgress steps={VENDOR_REGISTER_STEPS} currentIndex={step} />
          <p className="font-sans text-[16px] text-ink">{DRAFT_SAVED_NOTE}</p>

          <VendorFieldErrorsContext.Provider value={fieldErrors}>
            <VendorRegisterStepPanels
              state={state}
              onFieldChange={handleFieldChange}
              disabled={disabled}
              standPrices={standPrices}
              summary={summary}
              currentIndex={step}
              onGoToStep={goToStep}
              banner={
                showBanner && stepDescriptor ? (
                  <div ref={bannerRef} tabIndex={-1}>
                    <VendorRegisterStatusBanner descriptor={stepDescriptor} />
                  </div>
                ) : null
              }
            />
          </VendorFieldErrorsContext.Provider>

          {isLastStep ? null : <VendorOrderSummaryBar summary={summary} />}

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

          <div className="flex flex-wrap items-center gap-3">
            {step > 0 ? (
              <Button
                id="vendor-register-back"
                type="button"
                variant="ghost"
                disabled={disabled}
                onClick={() => goToStep(step - 1)}
              >
                Back
              </Button>
            ) : null}
            {isLastStep ? (
              <Button
                id="vendor-register-submit"
                type="submit"
                variant="primary"
                disabled={disabled || !hydrated}
              >
                {status === 'submitting' ? 'Submitting…' : 'Submit registration'}
              </Button>
            ) : (
              <Button id="vendor-register-next" type="submit" variant="primary" disabled={!hydrated}>
                Next
              </Button>
            )}
          </div>
        </form>
        </VendorRegisterUiContext.Provider>
      )}
    </div>
  );
}
