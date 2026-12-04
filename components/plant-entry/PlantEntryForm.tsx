'use client';

import { useEffect, useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';

import { SearchableCombobox } from '@/components/forms/SearchableCombobox';
import { Button } from '@/components/nos/Button';
import { VendorFormField, vendorFieldInputClass } from '@/components/vendors/VendorFormField';
import { normaliseCountrySearch } from '@/lib/countries';
import {
  INITIAL_PLANT_ENTRY_VALUES,
  buildPlantEntryRequestBody,
  newSubmissionToken,
  plantEntryErrorsByField,
  plantEntryFieldId,
  validatePlantEntryFormClientSide,
  type PlantEntryFormValues,
} from '@/lib/plant-entry-form-validation';
import { PLANT_ENTRY_LABELS, PLANT_ENTRY_SOCIETY_NAMES } from '@/lib/plant-entry-copy';
import {
  PLANT_ENTRY_ERROR_FIELDS,
  PLANT_ENTRY_ERROR_NETWORK,
  isDefinitiveAnswer,
  plantEntryRefusal,
} from '@/lib/plant-entry-messages';
import { useHydrated } from '@/lib/hooks/useHydrated';

import { PlantEntryPlantRows } from './PlantEntryPlantRows';
import { PlantEntrySuccess, type PlantEntryIssued } from './PlantEntrySuccess';
import { PlantEntryTerms } from './PlantEntryTerms';

/**
 * F3 (plant-entry-form) -- the public plant entry form, built like components/vendors/
 * VendorApplyForm.tsx: the same field, radio and checkbox components, error summary, honeypot,
 * hydration guard and submit lines. Posts to POST /api/plant-entries; the server issues the
 * grower code and plant IDs, which this form only displays.
 */
const SUMMARY_ID = 'plant-entry-error-summary';
const RESULT_ID = 'plant-entry-result';
// Existing vendor house lines (components/vendors/VendorApplyForm.tsx).
const REQUIRED_SENTENCE = 'All fields are required unless marked optional.';
const SUMMARY_HEADING = PLANT_ENTRY_ERROR_FIELDS;
const BOT_ERROR = 'Something went wrong. Please try again.';
// GAP (no approved wording): the Submit button label and the closed notice. "Submit" and
// "Submitting…" follow the vendor buttons; the closed notice is a placeholder for Brad's wording.
const SUBMIT_LABEL = 'Submit';
const SUBMITTING_LABEL = 'Submitting…';
export const PLANT_ENTRY_CLOSED_NOTICE = 'Plant entries are closed.';

const SOCIETY_ID = plantEntryFieldId('societyName');
const SOCIETY_NOUNS = ['society', 'societies'] as const;
const ERROR_BORDER_CLASS = 'border-[var(--status-error)]';
const ERROR_TEXT_CLASS = 'font-sans text-[14px] text-[var(--status-error)]';
const sectionHeadingClass = 'font-serif font-normal text-[20px] text-ink';
const summaryFocusClass =
  'focus:outline-2 focus:outline-solid focus:outline-primary focus:outline-offset-[3px]';
const errorBoxClass = 'space-y-2 rounded-sm border-2 border-[var(--status-error)] p-4';

type Status = 'idle' | 'submitting' | 'success' | 'error' | 'closed';

/**
 * The one request an unanswered attempt sent: its exact body and the plant names in it. A token is
 * bound to this content until a definitive answer arrives, so the form is locked on it meanwhile
 * and a retry re-sends this very string.
 */
interface SentAttempt {
  body: string;
  plantNames: string[];
}

interface SubmitBody {
  success?: boolean;
  growerCode?: string;
  plantIds?: string[];
  error?: string;
  fieldErrors?: string[];
}


function filterSocieties(query: string): string[] {
  const needle = normaliseCountrySearch(query);
  return PLANT_ENTRY_SOCIETY_NAMES.filter((name) => normaliseCountrySearch(name).includes(needle));
}

/** Moves focus to the control an error summary link points at (the first radio of a pair). */
function focusField(key: string) {
  const target = document.getElementById(plantEntryFieldId(key));
  if (!target) return;
  const focusable =
    target instanceof HTMLFieldSetElement ? target.querySelector<HTMLInputElement>('input') : target;
  focusable?.focus();
  focusable?.scrollIntoView({ block: 'center' });
}

interface PlantEntryFormProps {
  /** True when the closing instant has passed (the page reads it from lib/plant-entry.ts). */
  closed?: boolean;
}

export function PlantEntryForm({ closed = false }: PlantEntryFormProps) {
  const hydrated = useHydrated();
  const [values, setValues] = useState<PlantEntryFormValues>(INITIAL_PLANT_ENTRY_VALUES);
  const [hp, setHp] = useState(''); // honeypot: sent to the API as `_hp`, where a bot is dropped
  const [status, setStatus] = useState<Status>(closed ? 'closed' : 'idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [issued, setIssued] = useState<PlantEntryIssued | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  // Set synchronously, before React re-renders, so a double click cannot send twice.
  const submitting = useRef(false);
  // One token per mounted form, made on first use: one form session is at most one entry, so a
  // retry after a lost response is the same entry on the server. Never shown or logged.
  // Limitation (not fixed): a reload makes a new token and so can create a second entry.
  const submissionToken = useRef<string | null>(null);
  // The attempt with no definitive answer yet. The ref is read by the handler, the state drives
  // the lock (fields and row controls disabled, as while submitting).
  const sentRef = useRef<SentAttempt | null>(null);
  const [sent, setSent] = useState<SentAttempt | null>(null);
  // Set when any attempt with this token ended without a definitive answer, so it may have been
  // stored. Never cleared for this token: from then on only a 201 or the closed refusal (both
  // read after the server looked the token up) end the lock. See isDefinitiveAnswer.
  // Known limitation, not fixed: a page reload makes a new token, so a grower who reloads after a
  // lost response and submits again can create a second entry; the manager's register shows both.
  const indeterminateSeen = useRef(false);

  // Once a submit has been attempted the errors are exactly the check of the values now on screen,
  // recomputed on every render: no stored keys, so adding or removing a row can never leave a
  // mark on the wrong line or lose one. The summary and the fields read this one list.
  const errors = attempted ? plantEntryErrorsByField(validatePlantEntryFormClientSide(values)) : [];

  useEffect(() => {
    if (status === 'success') resultRef.current?.focus();
  }, [status]);

  function showErrors() {
    setAttempted(true);
    setStatus('idle');
    setErrorMessage(null);
    // The summary mounts on this render; focus it once it is in the DOM.
    requestAnimationFrame(() => summaryRef.current?.focus());
  }

  function unlock() {
    sentRef.current = null;
    setSent(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current || status === 'submitting' || status === 'closed') return;

    let attempt = sentRef.current;
    if (attempt === null) {
      if (hp.trim() !== '') {
        setStatus('error');
        setErrorMessage(BOT_ERROR);
        return;
      }
      if (validatePlantEntryFormClientSide(values).length > 0) {
        showErrors();
        return;
      }
      submissionToken.current ??= newSubmissionToken();
      attempt = {
        body: JSON.stringify(buildPlantEntryRequestBody(values, hp, submissionToken.current)),
        plantNames: values.plants.map((plant) => plant.plantName.trim()),
      };
    }

    submitting.current = true;
    sentRef.current = attempt;
    setSent(attempt);
    setStatus('submitting');
    setErrorMessage(null);
    try {
      const res = await fetch('/api/plant-entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: attempt.body,
      });
      // The shape is the submit route's own response; every read below is checked.
      const body = (await res.json().catch(() => undefined)) as SubmitBody | undefined;
      handleResponse(attempt, res.ok, res.status, body);
    } catch {
      // No answer: the outcome is unknown, so the form stays locked on what was sent.
      indeterminateSeen.current = true;
      setStatus('error');
      setErrorMessage(PLANT_ENTRY_ERROR_NETWORK);
    } finally {
      submitting.current = false;
    }
  }

  function handleResponse(
    attempt: SentAttempt,
    ok: boolean,
    httpStatus: number,
    body: SubmitBody | undefined,
  ) {
    const ids = body?.plantIds;
    if (ok && body?.success && typeof body.growerCode === 'string' && Array.isArray(ids)) {
      // Only what this 201 proves: its code and ids, paired with the rows of the request it
      // answers. If the counts differ, the ids are shown alone, never a row without an id.
      const paired = ids.length === attempt.plantNames.length;
      setIssued({
        growerCode: body.growerCode,
        plants: ids.map((plantId, index) => ({
          plantName: paired ? attempt.plantNames[index] : '',
          plantId,
        })),
      });
      unlock();
      setStatus('success');
      return;
    }
    const refusal = plantEntryRefusal(httpStatus, body?.error);
    // A 2xx whose body cannot be read proves nothing either.
    const readable = !ok || (body?.success === true && typeof body.growerCode === 'string');
    if (!readable || !isDefinitiveAnswer(httpStatus, body?.error, indeterminateSeen.current)) {
      // Unknown outcome (5xx, unexpected or unreadable answer, or a refusal that could have come
      // before the token lookup): stay locked, retry sends the same content, same token.
      indeterminateSeen.current = true;
      setStatus('error');
      setErrorMessage(refusal.kind === 'message' ? refusal.message : PLANT_ENTRY_ERROR_NETWORK);
      return;
    }
    unlock();
    if (body?.fieldErrors && body.fieldErrors.length > 0) {
      // The server found what the form's own check did not: show its line, not an empty list.
      if (validatePlantEntryFormClientSide(values).length > 0) showErrors();
      else {
        setStatus('error');
        setErrorMessage(PLANT_ENTRY_ERROR_FIELDS);
      }
      return;
    }
    if (refusal.kind === 'closed') {
      setStatus('closed');
      return;
    }
    setStatus('error');
    setErrorMessage(refusal.message);
  }

  // Locked while an attempt is unanswered (see SentAttempt) as well as while it is in flight.
  const disabled = status === 'submitting' || sent !== null;
  const errorFor = (key: string) => errors.find((entry) => entry.key === key)?.message;
  const societyError = errorFor('societyName');

  // The result region is always in the DOM, so a screen reader is already listening when the
  // success view arrives in it.
  return (
    <div className="space-y-8">
      <div
        ref={resultRef}
        id={RESULT_ID}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        className={summaryFocusClass}
      >
        {status === 'success' && issued ? <PlantEntrySuccess issued={issued} /> : null}
        {status === 'closed' ? (
          <p className="font-sans text-[15px] leading-relaxed text-ink">{PLANT_ENTRY_CLOSED_NOTICE}</p>
        ) : null}
      </div>
      {status === 'success' || status === 'closed' ? null : (
        <form method="post" onSubmit={handleSubmit} className="space-y-8" noValidate>
          <p className="font-sans text-[length:var(--fs-body,1rem)] leading-[1.55] text-ink">
            {REQUIRED_SENTENCE}
          </p>
          {errors.length > 0 ? (
            <div ref={summaryRef} id={SUMMARY_ID} tabIndex={-1} className={summaryFocusClass}>
              <div role="alert" className={errorBoxClass}>
                <p className="flex items-start gap-2 font-sans text-[15px] font-medium text-[var(--status-error)]">
                  <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                  <span>{SUMMARY_HEADING}</span>
                </p>
                <ul className="list-disc space-y-1 pl-5 font-sans text-[14px] text-ink">
                  {errors.map((entry) => (
                    <li key={entry.key}>
                      <a
                        href={`#${plantEntryFieldId(entry.key)}`}
                        onClick={(event) => {
                          event.preventDefault();
                          focusField(entry.key);
                        }}
                        className="underline underline-offset-2"
                      >
                        {entry.message}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}
          {status === 'error' && errorMessage ? (
            <div role="alert" className={errorBoxClass}>
              <p className="flex items-start gap-2 font-sans text-[15px] font-medium text-[var(--status-error)]">
                <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span>{errorMessage}</span>
              </p>
            </div>
          ) : null}

          <div className="space-y-5">
            <h2 className={sectionHeadingClass}>{PLANT_ENTRY_LABELS.growerGroup}</h2>
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <VendorFormField
                fieldKey="name"
                label={PLANT_ENTRY_LABELS.name}
                htmlType="text"
                value={values.name}
                onChange={(value) => setValues({ ...values, name: value })}
                disabled={disabled}
                required
                maxLength={100}
                showRequirement
                error={errorFor('name')}
                autoComplete="given-name"
              />
              <VendorFormField
                fieldKey="surname"
                label={PLANT_ENTRY_LABELS.surname}
                htmlType="text"
                value={values.surname}
                onChange={(value) => setValues({ ...values, surname: value })}
                disabled={disabled}
                required
                maxLength={100}
                showRequirement
                error={errorFor('surname')}
                autoComplete="family-name"
              />
              <div className="space-y-1.5">
                <SearchableCombobox
                  id={SOCIETY_ID}
                  name="societyName"
                  label={PLANT_ENTRY_LABELS.societyName}
                  labelClass="nos-form-label"
                  inputClass={`${vendorFieldInputClass} w-full${societyError ? ` ${ERROR_BORDER_CLASS}` : ''}`}
                  options={PLANT_ENTRY_SOCIETY_NAMES}
                  filter={filterSocieties}
                  value={values.societyName}
                  onChange={(value) => setValues({ ...values, societyName: value })}
                  disabled={disabled}
                  nouns={SOCIETY_NOUNS}
                  invalid={Boolean(societyError)}
                  describedBy={societyError ? `${SOCIETY_ID}-error` : undefined}
                />
                {societyError ? (
                  <p id={`${SOCIETY_ID}-error`} className={ERROR_TEXT_CLASS}>
                    {societyError}
                  </p>
                ) : null}
              </div>
              <VendorFormField
                fieldKey="contactCell"
                label={PLANT_ENTRY_LABELS.contactCell}
                htmlType="tel"
                value={values.contactCell}
                onChange={(value) => setValues({ ...values, contactCell: value })}
                disabled={disabled}
                required
                maxLength={30}
                showRequirement
                error={errorFor('contactCell')}
                autoComplete="tel"
              />
              <VendorFormField
                fieldKey="email"
                label={PLANT_ENTRY_LABELS.email}
                htmlType="email"
                value={values.email}
                onChange={(value) => setValues({ ...values, email: value })}
                disabled={disabled}
                required
                maxLength={254}
                showRequirement
                error={errorFor('email')}
                autoComplete="email"
              />
            </div>
          </div>

          <PlantEntryPlantRows
            rows={values.plants}
            onChange={(plants) => setValues({ ...values, plants })}
            disabled={disabled}
            errorFor={errorFor}
          />

          <PlantEntryTerms
            values={values}
            onChange={(key, value) => setValues({ ...values, [key]: value })}
            disabled={disabled}
            errorFor={errorFor}
          />

          {/* Honeypot -- visually hidden, tab-unreachable, aria-hidden. Mirrors VendorApplyForm. */}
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

          <Button type="submit" disabled={status === 'submitting' || !hydrated}>
            {status === 'submitting' ? SUBMITTING_LABEL : SUBMIT_LABEL}
          </Button>
        </form>
      )}
    </div>
  );
}
