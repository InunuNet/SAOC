'use client';

// State for the registration forms of every ticket type flagged requiresRegistration in the cart:
// one draft per ticket, and the field errors of the last submit attempt. One type is the one-line
// case of the same hook.
import { useState } from 'react';

import {
  checkDrafts,
  emptyDraft,
  hasErrors,
  keepFlaggedErrors,
  type DraftTextField,
  type RegistrationDraft,
  type RegistrationErrors,
} from '@/components/tickets/registrationDraft';
import {
  SOCIETY_EXCLUSIVE,
  type RegistrationPerson,
  type RegistrationShareSection,
} from '@/lib/registration';

function selectSocieties(current: string[], option: string, checked: boolean): string[] {
  // None, Independent Member and Overseas visitor each stand alone: choosing one clears every
  // other choice, and choosing a society clears all three.
  if (!checked) return current.filter((entry) => entry !== option);
  if (SOCIETY_EXCLUSIVE.includes(option)) return [option];
  return [...current.filter((entry) => !SOCIETY_EXCLUSIVE.includes(entry)), option];
}

// Ticking or unticking "Same as above" clears the section, so unticking shows it empty.
function withShared(
  draft: RegistrationDraft,
  section: RegistrationShareSection,
  checked: boolean
): RegistrationDraft {
  return section === 'contact'
    ? { ...draft, sameContact: checked, mobile: '', country: 'South Africa', province: '' }
    : { ...draft, sameMembership: checked, societies: [] };
}

export interface RegistrationLine {
  slug: string;
  count: number;
}

interface SlugState {
  stored: RegistrationDraft[];
  errors: RegistrationErrors[];
}

const EMPTY_STATE: SlugState = { stored: [], errors: [] };

export function useRegistrationForms(lines: RegistrationLine[]) {
  const [states, setStates] = useState<Record<string, SlugState>>({});
  // Counts submit attempts, so each form can open its first card with an error after each one.
  const [attempts, setAttempts] = useState(0);

  // A removed attendee's errors go with it, so a form added back later starts clean (the cart's
  // own attendee rows do the same). React re-renders at once when state is set during render.
  const stale = lines.some((line) => (states[line.slug]?.errors.length ?? 0) > line.count);
  if (stale) {
    setStates(
      Object.fromEntries(
        Object.entries(states).map(([slug, state]) => {
          const count = lines.find((line) => line.slug === slug)?.count ?? 0;
          return [slug, { ...state, errors: state.errors.slice(0, count) }];
        })
      )
    );
  }

  function patch(slug: string, update: (state: SlugState) => SlugState) {
    setStates((prev) => ({ ...prev, [slug]: update(prev[slug] ?? EMPTY_STATE) }));
  }

  function draftsFor(slug: string, count: number): RegistrationDraft[] {
    const stored = states[slug]?.stored ?? [];
    return Array.from({ length: count }, (_, i) => stored[i] ?? emptyDraft());
  }

  function formFor(line: RegistrationLine) {
    const { slug, count } = line;
    const state = states[slug] ?? EMPTY_STATE;
    const drafts = draftsFor(slug, count);

    // Drafts beyond the quantity are kept, so lowering and raising it again loses nothing typed.
    function applyDrafts(next: RegistrationDraft[]) {
      patch(slug, (prev) => ({
        stored: [...next, ...prev.stored.slice(next.length)],
        errors: hasErrors(prev.errors)
          ? keepFlaggedErrors(prev.errors, checkDrafts(next.slice(0, count), slug).errors)
          : prev.errors,
      }));
    }

    function change(attendee: number, update: (draft: RegistrationDraft) => RegistrationDraft) {
      applyDrafts(drafts.map((draft, i) => (i === attendee - 1 ? update(draft) : draft)));
    }

    function setField(attendee: number, field: DraftTextField, value: string) {
      change(attendee, (draft) => ({ ...draft, [field]: value,
        ...(field === 'country' && value !== 'South Africa' ? { province: '' } : {}),
        ...(field === 'judgeAccreditation' && !value.startsWith('Yes, with ') ? { judgeAvailable: false, judgeDates: [] } : {}),
        ...(field === 'dietary' && value !== 'Other' ? { dietaryOther: '' } : {}),
      }));
    }

    function setAvailability(attendee: number, checked: boolean) {
      change(attendee, (draft) => ({ ...draft, judgeAvailable: checked, judgeDates: checked ? draft.judgeDates : [] }));
    }

    function setJudgeDate(attendee: number, date: string, checked: boolean) {
      change(attendee, (draft) => ({ ...draft, judgeDates: checked ? [...draft.judgeDates, date] : draft.judgeDates.filter((entry) => entry !== date) }));
    }

    function setSociety(attendee: number, option: string, checked: boolean) {
      change(attendee, (draft) => ({
        ...draft,
        societies: selectSocieties(draft.societies, option, checked),
      }));
    }

    function setShared(attendee: number, section: RegistrationShareSection, checked: boolean) {
      change(attendee, (draft) => withShared(draft, section, checked));
    }

    // Runs on every submit attempt. Returns the people to post, or null with the errors shown.
    function validate() {
      const { errors: found, people } = checkDrafts(drafts, slug);
      patch(slug, (prev) => ({ ...prev, errors: found }));
      setAttempts((previous) => previous + 1);
      return hasErrors(found) ? null : people;
    }

    return {
      drafts,
      errors: state.errors.slice(0, count),
      attempts,
      setField,
      setSociety,
      setShared,
      setAvailability,
      setJudgeDate,
      validate,
    };
  }

  // Validates every line at once, so one submit shows every type's errors. Returns the people
  // per slug, or null when any line has errors.
  function validateAll(): Record<string, RegistrationPerson[]> | null {
    const next: Record<string, SlugState> = { ...states };
    const people: Record<string, RegistrationPerson[]> = {};
    let failed = false;
    for (const line of lines) {
      if (line.count === 0) continue;
      const checked = checkDrafts(draftsFor(line.slug, line.count), line.slug);
      next[line.slug] = { stored: states[line.slug]?.stored ?? [], errors: checked.errors };
      if (checked.people === null || hasErrors(checked.errors)) failed = true;
      else people[line.slug] = checked.people;
    }
    setStates(next);
    setAttempts((previous) => previous + 1);
    return failed ? null : people;
  }

  return { formFor, validateAll, errorsFor: (slug: string) => states[slug]?.errors ?? [] };
}

export type RegistrationFormState = ReturnType<
  ReturnType<typeof useRegistrationForms>['formFor']
>;
