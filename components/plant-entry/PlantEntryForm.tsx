'use client';

import { useEffect, useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';

import { SearchableCombobox } from '@/components/forms/SearchableCombobox';
import { Button } from '@/components/nos/Button';
import { VendorFormField, vendorFieldInputClass } from '@/components/vendors/VendorFormField';
import { normaliseCountrySearch } from '@/lib/countries';
import {
  INITIAL_PLANT_ENTRY_VALUES,
  buildPlantEntryPayload,
  plantEntryErrorsByField,
  plantEntryFieldId,
  validatePlantEntryFormClientSide,
  type PlantEntryFieldError,
  type PlantEntryFormValues,
} from '@/lib/plant-entry-form-validation';
import { PLANT_ENTRY_LABELS, PLANT_ENTRY_SOCIETY_NAMES } from '@/lib/plant-entry-copy';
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
// Machine code of the submit route's closed refusal (lib/plant-entry-submit.ts).
const CLOSED_ERROR_CODE = 'plant-entry-closed';
// Existing vendor house lines (components/vendors/VendorApplyForm.tsx).
const REQUIRED_SENTENCE = 'All fields are required unless marked optional.';
const SUMMARY_HEADING = 'Please check the highlighted fields.';
const NETWORK_ERROR = 'Failed to reach the server. Please try again.';
const SUBMIT_ERROR = 'Failed to submit your application. Please try again.';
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
  const [hp, setHp] = useState(''); // honeypot -- never sent to the API
  const [status, setStatus] = useState<Status>(closed ? 'closed' : 'idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errors, setErrors] = useState<PlantEntryFieldError[]>([]);
  const [issued, setIssued] = useState<PlantEntryIssued | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (status === 'success') resultRef.current?.focus();
  }, [status]);

  function update(next: PlantEntryFormValues) {
    setValues(next);
    // After an invalid submit, re-validate as the grower corrects: a field that is now valid
    // drops its inline error, aria-invalid and summary entry. Fields not flagged never gain one.
    if (errors.length > 0) {
      const flagged = new Set(errors.map((entry) => entry.key));
      setErrors(
        plantEntryErrorsByField(validatePlantEntryFormClientSide(next)).filter((entry) =>
          flagged.has(entry.key),
        ),
      );
    }
  }

  function showErrors(list: PlantEntryFieldError[]) {
    setErrors(list);
    setStatus('idle');
    setErrorMessage(null);
    // The summary mounts on this render; focus it once it is in the DOM.
    requestAnimationFrame(() => summaryRef.current?.focus());
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (status === 'submitting' || status === 'closed') return;

    if (hp.trim() !== '') {
      setStatus('error');
      setErrorMessage(BOT_ERROR);
      return;
    }
    const invalid = plantEntryErrorsByField(validatePlantEntryFormClientSide(values));
    if (invalid.length > 0) {
      showErrors(invalid);
      return;
    }

    setStatus('submitting');
    setErrorMessage(null);
    setErrors([]);
    try {
      const res = await fetch('/api/plant-entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPlantEntryPayload(values)),
      });
      // The shape is the submit route's own response; every read below is checked.
      const body = (await res.json().catch(() => undefined)) as SubmitBody | undefined;
      handleResponse(res.ok, body);
    } catch {
      setStatus('error');
      setErrorMessage(NETWORK_ERROR);
    }
  }

  function handleResponse(ok: boolean, body: SubmitBody | undefined) {
    const ids = body?.plantIds;
    if (ok && body?.success && typeof body.growerCode === 'string' && Array.isArray(ids)) {
      setIssued({
        growerCode: body.growerCode,
        plants: values.plants.map((plant, index) => ({
          plantName: plant.plantName.trim(),
          plantId: ids[index] ?? '',
        })),
      });
      setStatus('success');
      return;
    }
    if (body?.error === CLOSED_ERROR_CODE) {
      setStatus('closed');
      return;
    }
    if (body?.fieldErrors && body.fieldErrors.length > 0) {
      showErrors(plantEntryErrorsByField(body.fieldErrors));
      return;
    }
    setStatus('error');
    setErrorMessage(body?.error ?? SUBMIT_ERROR);
  }

  const disabled = status === 'submitting';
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
                onChange={(value) => update({ ...values, name: value })}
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
                onChange={(value) => update({ ...values, surname: value })}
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
                  onChange={(value) => update({ ...values, societyName: value })}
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
                onChange={(value) => update({ ...values, contactCell: value })}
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
                onChange={(value) => update({ ...values, email: value })}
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
            onChange={(plants) => update({ ...values, plants })}
            disabled={disabled}
            errorFor={errorFor}
          />

          <PlantEntryTerms
            values={values}
            onChange={(key, value) => update({ ...values, [key]: value })}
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

          <Button type="submit" disabled={disabled || !hydrated}>
            {status === 'submitting' ? SUBMITTING_LABEL : SUBMIT_LABEL}
          </Button>
        </form>
      )}
    </div>
  );
}
