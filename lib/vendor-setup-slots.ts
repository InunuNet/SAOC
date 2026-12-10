// Preferred set-up day and 1-hour slot for the vendor registration form (round 1, F5).
// Pure and client-safe: no imports, so the form, the client validator and the server validator
// share one list. Source: Brad ruling 12 and the Lee-Ann form ("slots will be allocated by hour").

export interface VendorSetupDay {
  /** ISO date, stored on the submission as `setupDay`. */
  value: string;
  label: string;
  /** Slot start times, stored on the submission as `setupSlot`. Each slot lasts one hour. */
  slots: readonly string[];
}

const TUESDAY_WEDNESDAY_SLOTS: readonly string[] = [
  '09:00',
  '10:00',
  '11:00',
  '12:00',
  '13:00',
  '14:00',
  '15:00',
];

export const VENDOR_SETUP_DAYS: readonly VendorSetupDay[] = [
  { value: '2027-09-21', label: 'Tuesday 21 September 2027', slots: TUESDAY_WEDNESDAY_SLOTS },
  { value: '2027-09-22', label: 'Wednesday 22 September 2027', slots: TUESDAY_WEDNESDAY_SLOTS },
  { value: '2027-09-23', label: 'Thursday 23 September 2027', slots: ['09:00', '10:00', '11:00'] },
];

const SLOT_START_PATTERN = /^(\d{2}):00$/;

/** "09:00" becomes "09:00–10:00". An unrecognised value is returned unchanged. */
export function setupSlotLabel(slot: string): string {
  const match = SLOT_START_PATTERN.exec(slot);
  if (match === null) return slot;
  const end = String(Number(match[1]) + 1).padStart(2, '0');
  return `${slot}–${end}:00`;
}

/** The slots offered on one day, or an empty list for an unknown or blank day. */
export function setupSlotsForDay(day: string): readonly string[] {
  return VENDOR_SETUP_DAYS.find((entry) => entry.value === day)?.slots ?? [];
}

/**
 * True when the pair is acceptable. Both parts are optional; a slot needs a day, and the slot
 * must be one that day offers. Blank strings count as absent.
 */
export function isValidSetupChoice(day: string | undefined, slot: string | undefined): boolean {
  const hasDay = day !== undefined && day !== '';
  const hasSlot = slot !== undefined && slot !== '';
  if (hasDay && !VENDOR_SETUP_DAYS.some((entry) => entry.value === day)) return false;
  if (!hasSlot) return true;
  if (!hasDay) return false;
  return setupSlotsForDay(day).includes(slot);
}

/**
 * Error messages for a set-up choice, shared by the server and client validators. An unknown
 * day names setupDay; a slot that its day does not offer, or a slot with no day, names setupSlot.
 */
export function setupChoiceErrors(day: unknown, slot: unknown): string[] {
  const errors: string[] = [];
  const dayText = typeof day === 'string' ? day : undefined;
  const slotText = typeof slot === 'string' ? slot : undefined;
  if (day !== undefined && (dayText === undefined || !isValidSetupChoice(dayText, undefined))) {
    errors.push('setupDay must be one of the offered set-up days');
  }
  if (slot !== undefined && slot !== '' && (slotText === undefined || !isValidSetupChoice(dayText, slotText))) {
    errors.push('setupSlot must be one of the slots offered on the chosen set-up day');
  }
  return errors;
}
