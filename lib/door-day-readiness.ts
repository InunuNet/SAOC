import { ALWAYS_DAY_SELECTION_TYPES, validDaysFor } from '@/lib/checkin-day-policy';

/** The fields of a Sanity ticketType the door-day rule depends on. */
export interface DoorDayType {
  slug: string;
  active: boolean;
  demo?: boolean;
  requiresDaySelection: boolean | null;
  excludedDays: unknown;
}

export type DoorDayRule = 'chosen-day' | 'fixed-days' | 'unconfigured';

export interface DoorDayRow {
  slug: string;
  rule: DoorDayRule;
  validDays: string[];
  /** True when the type is admitted once on each of several valid days. */
  perDay: boolean;
}

export interface DoorDayReadiness {
  rows: DoorDayRow[];
  /** Slugs that cannot be admitted correctly: unconfigured, or no valid day at all. */
  blocking: string[];
}

function compareSlug(a: { slug: string }, b: { slug: string }): number {
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

function ruleFor(type: DoorDayType): DoorDayRule {
  if (type.requiresDaySelection === true || ALWAYS_DAY_SELECTION_TYPES.includes(type.slug)) {
    return 'chosen-day';
  }
  return Array.isArray(type.excludedDays) ? 'fixed-days' : 'unconfigured';
}

/**
 * Per active, non-demo ticket type, the door rule that applies and the days it is valid on.
 * A type whose days are not set still admits once on any show day (today's rule), but it is
 * listed as blocking so the owner configures it before the show.
 */
export function doorDayReadiness(
  types: readonly DoorDayType[],
  window: { startDate: Date; endDate: Date } | null
): DoorDayReadiness {
  const rows: DoorDayRow[] = types
    .filter((type) => type.active && type.demo !== true)
    .map((type) => {
      const rule = ruleFor(type);
      const configured = Array.isArray(type.excludedDays) ? type.excludedDays : [];
      const validDays = validDaysFor(window, configured) ?? [];
      return { slug: type.slug, rule, validDays, perDay: rule === 'fixed-days' && validDays.length > 1 };
    })
    .sort(compareSlug);
  const blocking = rows
    .filter((row) => row.rule === 'unconfigured' || row.validDays.length === 0)
    .map((row) => row.slug);
  return { rows, blocking };
}
