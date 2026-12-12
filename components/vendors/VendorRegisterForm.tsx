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
import { VendorRegisterSubmittingNote } from './VendorRegisterSubmittingNote';
import { validateVendorRegisterFormClientSide } from '@/lib/vendor-register-form-validation';
import {
  placeVendorRegisterErrors,
  liveStandCapErrors,
  withoutEditedFields,
} from '@/lib/vendor-register-field-errors';
import {
  changedVendorAddressFieldKeys,
  parseVendorAddressParts,
} from '@/lib/vendor-address';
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
  previousShownStepIndex,
  shownVendorRegisterStepIndexes,
  ADDRESS_VENDOR_REGISTER_STEP_INDEX,
  CHECK_VENDOR_REGISTER_STEP_INDEX,
  stepAfterSave,
  validateVendorRegisterStep,
  VENDOR_REGISTER_STEPS,
} from '@/lib/vendor-register-steps';
import { buildVendorOrderSummary } from '@/lib/vendor-order-summary';
import { withLockedEditValues, withoutLockedFieldErrors } from '@/lib/vendor-register-edit-prefill';
import { withSignatureDefault, type VendorRegisterPrefill } from '@/lib/vendor-register-prefill';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { VendorFieldErrorsContext } from './VendorFieldErrorsContext';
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

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

interface VendorRegisterFormProps {
  /** Business name from the verified application document; the field stays editable. */
  initialBusinessName?: string;
  /** Per-size stand prices resolved on the server; null or absent shows sizes without prices. */
  standPrices?: VendorStandPriceQuote[] | null;
  /** Opaque key for this vendor's saved draft (localStorage); empty keeps no draft. */
  draftKey?: string;
  /** Server-made value tying this form to its session; sent back as `formFor` with the registration. */
  formBinding?: string;
  /** Stand size the vendor indicated on the application (single, double or triple). */
  initialBoothSize?: string;
  /** Answers from the application (contact, trading name, categories); a saved draft wins. */
  initialAnswers?: VendorRegisterPrefill;
  /**
   * Correction mode: the vendor is updating a registration an admin reopened. `original` is the
   * stored registration as form state; its locked answers are shown read-only and always win.
   */
  edit?: { original: VendorRegisterFormState };
}

const EDIT_ENDPOINT = '/api/vendors/register/edit';
const CREATE_ENDPOINT = '/api/vendors/register';
// The edit route answers 200 on success; the shared response mapper reads the create route's 201.
const CREATED_STATUS = 201;
const EDIT_NOTICE =
  'You are correcting a registration you already sent. Your earlier answers are filled in. Your current logo and photos are kept unless you choose new ones. You can send your corrections once.';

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
  formBinding = '',
  initialBoothSize,
  initialAnswers,
  edit,
}: VendorRegisterFormProps = {}) {
  const original = edit?.original;
  const editMode = original !== undefined;
  const [state, setState] = useState<VendorRegisterFormState>(() =>
    original ? original : withSignatureDefault({
      ...INITIAL_STATE,
      ...initialAnswers,
      businessName: initialBusinessName ?? '',
      boothSize: initialBoothSize ?? INITIAL_STATE.boothSize,
    }),
  );
  const [step, setStep] = useState(0);
  // True while a page opened from Check your answers (Change) is being fixed.
  const [returnToCheck, setReturnToCheck] = useState(false);
  const [restored, setRestored] = useState(false);
  const [hp, setHp] = useState(''); // honeypot -- never sent to the API
  const [status, setStatus] = useState<Status>('idle');
  const [descriptor, setDescriptor] = useState<VendorRegisterResponseDescription | null>(null);
  // The 4-hour registration session ended: answers stay, the vendor re-enters the code in place.
  const [sessionExpired, setSessionExpired] = useState(false);
  const [notice, setNotice] = useState('');
  const reentryRef = useRef<HTMLDivElement>(null);
  const pendingSubmit = useRef(false);
  // True while the country box holds text that matches no country: Next, Save and Agree refuse.
  const countryUnmatched = useRef(false);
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
  const submitErrors = useMemo(
    () =>
      descriptor?.kind === 'validation-error'
        ? withoutEditedFields(
            placeVendorRegisterErrors(descriptor.fieldErrors).placed,
            edited.for === descriptor ? edited.keys : NO_EDITED_KEYS,
          )
        : NO_FIELD_ERRORS,
    [descriptor, edited],
  );
  // Tables and chairs over the stand's room show at once, e.g. after a smaller stand is chosen.
  const fieldErrors = useMemo(() => {
    const live = liveStandCapErrors(state);
    return live.size === 0 ? submitErrors : new Map([...submitErrors, ...live]);
  }, [submitErrors, state]);

  const summary = useMemo(() => buildVendorOrderSummary(state, standPrices), [state, standPrices]);

  // The draft is read after mount, never during render, so the server and first client render
  // agree. The saved step and fields come back; the terms acceptance never does.
  useEffect(() => {
    const draft = loadVendorRegisterDraft(browserDraftStorage(), draftKey);
    if (draft) {
      // Restoring from localStorage is an external-system read that exists only after mount.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      const restoredState = withSignatureDefault({
        ...draft.state,
        businessName: draft.state.businessName || (initialBusinessName ?? ''),
      });
      setState(original ? withLockedEditValues(restoredState, original) : restoredState);
      setStep(draft.step);
    }
    setRestored(true);
  }, [draftKey, initialBusinessName, original]);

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
    () => ({
      markOptional: true,
      onSessionExpired: handleUploadSessionExpired,
      onCountryUnmatchedChange: (unmatched: boolean) => {
        countryUnmatched.current = unmatched;
      },
      countryResetKey: step,
    }),
    // handleUploadSessionExpired only touches refs and state setters, so it never goes stale.
    // The key follows the step, so the country field resets on every step change, Back included.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [step],
  );

  // The unmatched-country block belongs to the Address page only: any step change clears it.
  useEffect(() => {
    countryUnmatched.current = false;
  }, [step]);

  const handleFieldChange: VendorRegisterFieldChangeHandler = (key, value) => {
    setState((prev) => applyVendorRegisterFieldChange(prev, key, value));
    setEdited((prev) => {
      const keys = new Set(prev.for === descriptor ? prev.keys : NO_EDITED_KEYS);
      keys.add(key);
      // An address edits as one value, but each of its parts carries its own error mark.
      for (const prefix of ['physicalAddress', 'postalAddress'] as const) {
        if (key !== `${prefix}Parts`) continue;
        const after = parseVendorAddressParts(value);
        if (after === null) continue;
        for (const partKey of changedVendorAddressFieldKeys(prefix, state[`${prefix}Parts`], after)) {
          keys.add(partKey);
        }
      }
      return { for: descriptor, keys };
    });
  };

  function goToStep(next: number) {
    focusStepHeading.current = true;
    setDescriptor(null);
    setStep(next);
  }

  // Refuses while the country text matches no country: the field shows its own message and takes focus.
  function refuseUnmatchedCountry(): boolean {
    if (step !== ADDRESS_VENDOR_REGISTER_STEP_INDEX || !countryUnmatched.current) return false;
    document.getElementById('vendor-register-countryOfBusinessRegistration')?.focus();
    return true;
  }

  function handleNext() {
    if (refuseUnmatchedCountry()) return;
    const stepErrors = validateVendorRegisterStep(state, step);
    const errors = editMode ? withoutLockedFieldErrors(stepErrors) : stepErrors;
    if (errors.length > 0) {
      setDescriptor({
        kind: 'validation-error',
        message: 'Please check the highlighted fields.',
        fieldErrors: errors,
      });
      return;
    }
    const target = stepAfterSave(step, state, returnToCheck);
    // Still on the way back to Check while the Food page comes first.
    setReturnToCheck(returnToCheck && target !== CHECK_VENDOR_REGISTER_STEP_INDEX);
    goToStep(target);
  }

  function handleChangeFromCheck(stepIndex: number) {
    setReturnToCheck(true);
    goToStep(stepIndex);
  }

  function handleBack() {
    // Back from a page opened by Change goes back to Check, where the vendor came from.
    const target = returnToCheck
      ? CHECK_VENDOR_REGISTER_STEP_INDEX
      : (previousShownStepIndex(step, state) ?? step);
    setReturnToCheck(false);
    goToStep(target);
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

    if (refuseUnmatchedCountry()) return;

    const allErrors = validateVendorRegisterFormClientSide(state);
    const clientErrors = editMode ? withoutLockedFieldErrors(allErrors) : allErrors;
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
      const res = await fetch(editMode ? EDIT_ENDPOINT : CREATE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(buildVendorRegistrationPayload(
            original ? withLockedEditValues(state, original) : state,
          ) as Record<string, unknown>),
          formFor: formBinding,
        }),
      });
      const body = await res.json().catch(() => undefined);
      const result = describeVendorRegistrationResponse(
        editMode && res.status === 200 ? CREATED_STATUS : res.status,
        body,
      );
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
  // The numbered pages: everything but the welcome page, and Food only when it applies.
  const numberedSteps = shownVendorRegisterStepIndexes(state)
    .filter((index) => index !== 0)
    .map((index) => ({ index, definition: VENDOR_REGISTER_STEPS[index] }));
  const progressPosition = numberedSteps.findIndex((entry) => entry.index === step);

  // Only the current step's errors show on it; a message that is not a validation list shows as is.
  const stepDescriptor =
    descriptor?.kind === 'validation-error'
      ? { ...descriptor, fieldErrors: errorsForStep(descriptor.fieldErrors, step) }
      : descriptor;
  const showBanner =
    stepDescriptor !== null &&
    stepDescriptor.kind !== 'success' &&
    stepDescriptor.kind !== 'session-expired' &&
    stepDescriptor.kind !== 'form-session-mismatch' &&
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
          <VendorRegisterSuccess
            descriptor={descriptor}
            businessName={state.businessName}
            editMode={editMode}
          />
        </>
      ) : (
        <VendorRegisterUiContext.Provider value={uiContext}>
        {descriptor?.kind === 'form-session-mismatch' ? (
          <div role="alert" className="mb-8 space-y-4 font-sans text-[16px] text-ink">
            <p>{descriptor.message}</p>
            <Button id="vendor-register-reload" type="button" variant="primary" onClick={() => window.location.reload()}>
              Reload the page
            </Button>
          </div>
        ) : null}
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
        {descriptor?.kind === 'form-session-mismatch' ? null : (
        <form
          method="post"
          onSubmit={handleSubmit}
          className="space-y-8"
          noValidate
        >
          {step > 0 ? (
            <button
              id="vendor-register-back"
              type="button"
              disabled={disabled}
              onClick={handleBack}
              className="min-h-11 min-w-11 px-2 font-sans text-[16px] underline underline-offset-4 text-primary-800 disabled:opacity-60"
            >
              Back
            </button>
          ) : null}
          <VendorRegisterProgress
            steps={numberedSteps.map((entry) => entry.definition)}
            currentIndex={progressPosition}
          />
          {editMode ? <p className="font-sans text-[16px] text-ink">{EDIT_NOTICE}</p> : null}
          <p className="font-sans text-[16px] text-ink">{DRAFT_SAVED_NOTE}</p>

          <VendorFieldErrorsContext.Provider value={fieldErrors}>
            <VendorRegisterStepPanels
              state={state}
              onFieldChange={handleFieldChange}
              disabled={disabled}
              editMode={editMode}
              standPrices={standPrices}
              summary={summary}
              currentIndex={step}
              onGoToStep={handleChangeFromCheck}
              banner={
                showBanner && stepDescriptor ? (
                  <div ref={bannerRef} tabIndex={-1}>
                    <VendorRegisterStatusBanner descriptor={stepDescriptor} />
                  </div>
                ) : null
              }
            />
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

          <div className="flex flex-wrap items-center gap-3">
            {isLastStep ? (
              <Button
                id="vendor-register-submit"
                type="submit"
                variant="primary"
                disabled={disabled || !hydrated}
              >
                {status === 'submitting' ? 'Submitting…' : editMode ? 'Send my corrections' : 'Submit registration'}
              </Button>
            ) : (
              <Button id="vendor-register-next" type="submit" variant="primary" disabled={!hydrated}>
                {step === 0
                  ? 'Start'
                  : returnToCheck
                    ? 'Save and go back to check your answers'
                    : 'Save and continue'}
              </Button>
            )}
          </div>
          {isLastStep ? <VendorRegisterSubmittingNote submitting={status === 'submitting'} /> : null}
        </form>
        )}
        </VendorRegisterUiContext.Provider>
      )}
    </div>
  );
}
