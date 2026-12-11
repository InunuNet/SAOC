// Draft of the vendor registration form, kept in localStorage so closing the tab, or coming back
// from the approval email in a new tab, does not lose the vendor's work. It is cleared on a
// successful submit and dropped after 30 days. Pure and client-safe: the storage is injected, and
// every call swallows a storage failure (private mode, quota, blocked site data) so the form
// still works.
// Stored: the step and the field state only. Never the registration code, the honeypot, a
// file, or the terms acceptance (the vendor re-ticks it on every visit).
import {
  EMPTY_VENDOR_ADDRESS,
  parseVendorAddressParts,
  vendorAddressFromLegacyText,
} from './vendor-address';
import { INITIAL_STATE } from './vendor-register-form-initial-state';
import type { VendorRegisterFormState } from './vendor-register-form-payload';
import { LAST_VENDOR_REGISTER_STEP_INDEX } from './vendor-register-steps';
import { highestLegacyStaffCount } from './vendor-staff-count';
import { STAGED_ASSET_REF_PATTERN } from './vendor-staged-marketing-assets';

export const VENDOR_REGISTER_DRAFT_PREFIX = 'saoc:vendor-register-draft:';

const DRAFT_VERSION = 4;
/** The seven-page form's drafts: dated, with step numbers that mean other pages now. */
const SEVEN_PAGE_DRAFT_VERSION = 3;
/** The version that stored no save time; its drafts are read as saved now, on the first step. */
const UNDATED_DRAFT_VERSION = 2;
/** A draft older than this is dropped on load. */
export const VENDOR_REGISTER_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** The four-step form's drafts: fields are kept, but its step numbers mean other pages now. */
const LEGACY_DRAFT_VERSION = 1;

export interface VendorRegisterDraft {
  step: number;
  state: VendorRegisterFormState;
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storageKey(draftKey: string): string {
  return `${VENDOR_REGISTER_DRAFT_PREFIX}${draftKey}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampStep(step: unknown): number {
  if (typeof step !== 'number' || !Number.isInteger(step)) return 0;
  return Math.min(Math.max(step, 0), LAST_VENDOR_REGISTER_STEP_INDEX);
}

const VEHICLE_ROW_KEYS = ['registrationNumber', 'vehicleType', 'vehicleTypeOther'] as const;

/** A stored vehicles value must be rows of three strings, or the form would read a missing cell. */
function isVehicleRows(stored: unknown): boolean {
  return (
    Array.isArray(stored) &&
    stored.every((row) => isRecord(row) && VEHICLE_ROW_KEYS.every((key) => typeof row[key] === 'string'))
  );
}

const MARKETING_SLOTS = Object.keys(INITIAL_STATE.marketingAssets);
const MAX_STORED_FILE_NAME_LENGTH = 255;

/**
 * A stored marketingAssets value keeps only slots whose ref still matches the strict pattern for
 * that slot; anything else resets that slot to empty. No bytes or blob URLs are ever stored.
 */
function restoreMarketingAssets(stored: unknown): VendorRegisterFormState['marketingAssets'] {
  const restored: VendorRegisterFormState['marketingAssets'] = { ...INITIAL_STATE.marketingAssets };
  if (!isRecord(stored)) return restored;
  for (const slot of MARKETING_SLOTS) {
    const entry = stored[slot];
    if (
      isRecord(entry) &&
      typeof entry.ref === 'string' &&
      typeof entry.fileName === 'string' &&
      entry.fileName.length <= MAX_STORED_FILE_NAME_LENGTH &&
      entry.ref.startsWith(`${slot}.`) &&
      STAGED_ASSET_REF_PATTERN.test(entry.ref)
    ) {
      restored[slot as keyof typeof restored] = { ref: entry.ref, fileName: entry.fileName };
    }
  }
  return restored;
}

/** True when the stored value has the same shape as the initial value for that field. */
function sameShape(initial: unknown, stored: unknown): boolean {
  if (Array.isArray(initial)) return Array.isArray(stored);
  return typeof initial === typeof stored;
}

const ADDRESS_KEYS = [
  ['physicalAddressParts', 'physicalAddress'],
  ['postalAddressParts', 'postalAddress'],
] as const;

/**
 * An address comes back as its parts. A draft saved before the split holds one string instead
 * (physicalAddress / postalAddress): it goes into the street line, on one line.
 */
function restoreAddressParts(stored: Record<string, unknown>, partsKey: string, legacyKey: string) {
  const parts = parseVendorAddressParts(stored[partsKey]);
  if (parts !== null) return parts;
  const legacy = stored[legacyKey];
  if (typeof legacy === 'string') return vendorAddressFromLegacyText(legacy);
  return { ...EMPTY_VENDOR_ADDRESS };
}

/** Keeps only the known keys whose stored value has the right type; the rest stay initial. */
function restoreState(stored: unknown): VendorRegisterFormState {
  const restored: Record<string, unknown> = { ...INITIAL_STATE };
  if (isRecord(stored)) {
    for (const [partsKey, legacyKey] of ADDRESS_KEYS) {
      restored[partsKey] = restoreAddressParts(stored, partsKey, legacyKey);
    }
    for (const [key, initial] of Object.entries(INITIAL_STATE)) {
      if (ADDRESS_KEYS.some(([partsKey]) => partsKey === key)) continue;
      const value = stored[key];
      if (value === undefined || !sameShape(initial, value)) continue;
      if (key === 'vehicles' && !isVehicleRows(value)) continue;
      if (key === 'marketingAssets') {
        restored[key] = restoreMarketingAssets(value);
        continue;
      }
      restored[key] = value;
    }
  }
  if (isRecord(stored) && restored.staffCount === '') {
    // A draft saved with per-day staff counts comes back as the highest of them.
    restored.staffCount = highestLegacyStaffCount(stored);
  }
  restored.termsAccepted = false;
  // Every key came from INITIAL_STATE with a matching type, so the object has the state's shape.
  return restored as unknown as VendorRegisterFormState;
}

export function saveVendorRegisterDraft(
  storage: DraftStorage | null | undefined,
  draftKey: string,
  draft: VendorRegisterDraft,
  now: number = Date.now(),
): void {
  if (!storage || draftKey === '') return;
  try {
    // The acceptance is never stored: the vendor ticks it again on each visit.
    const state = { ...draft.state, termsAccepted: false };
    storage.setItem(
      storageKey(draftKey),
      JSON.stringify({ v: DRAFT_VERSION, savedAt: now, step: clampStep(draft.step), state }),
    );
  } catch {
    // Storage unavailable or full: the form keeps working without a draft.
  }
}

export function loadVendorRegisterDraft(
  storage: DraftStorage | null | undefined,
  draftKey: string,
  now: number = Date.now(),
): VendorRegisterDraft | null {
  if (!storage || draftKey === '') return null;
  try {
    const raw = storage.getItem(storageKey(draftKey));
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (parsed.v === DRAFT_VERSION) {
      const savedAt = parsed.savedAt;
      const fresh =
        typeof savedAt === 'number' &&
        Number.isFinite(savedAt) &&
        now - savedAt <= VENDOR_REGISTER_DRAFT_MAX_AGE_MS;
      if (!fresh) {
        storage.removeItem(storageKey(draftKey));
        return null;
      }
      return { step: clampStep(parsed.step), state: restoreState(parsed.state) };
    }
    if (parsed.v === SEVEN_PAGE_DRAFT_VERSION) {
      const savedAt = parsed.savedAt;
      const fresh =
        typeof savedAt === 'number' &&
        Number.isFinite(savedAt) &&
        now - savedAt <= VENDOR_REGISTER_DRAFT_MAX_AGE_MS;
      if (!fresh) {
        storage.removeItem(storageKey(draftKey));
        return null;
      }
      return { step: 0, state: restoreState(parsed.state) };
    }
    if (parsed.v === UNDATED_DRAFT_VERSION) return { step: 0, state: restoreState(parsed.state) };
    if (parsed.v === LEGACY_DRAFT_VERSION) return { step: 0, state: restoreState(parsed.state) };
    return null;
  } catch {
    return null;
  }
}

export function clearVendorRegisterDraft(
  storage: DraftStorage | null | undefined,
  draftKey: string,
): void {
  if (!storage || draftKey === '') return;
  try {
    storage.removeItem(storageKey(draftKey));
  } catch {
    // Storage unavailable: nothing to clear.
  }
}
