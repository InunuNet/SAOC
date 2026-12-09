// Vehicle rows for the vendor registration form (round 1, F5). Pure and client-safe: relative
// imports only. vehiclesForDisplay() is shared by the admin detail and the CSV export.
import type { VendorVehicleType } from '../types/index';

export const VENDOR_VEHICLE_MAX_ROWS = 10;
export const VENDOR_VEHICLE_REGISTRATION_MAX_LENGTH = 30;
export const VENDOR_VEHICLE_OTHER_MAX_LENGTH = 100;

export const VENDOR_VEHICLE_TYPE_OPTIONS: ReadonlyArray<{
  value: VendorVehicleType;
  label: string;
}> = [
  { value: 'car', label: 'Car' },
  { value: 'suv-bakkie', label: 'SUV / Bakkie' },
  { value: 'panel-van', label: 'Panel Van' },
  { value: 'delivery-van', label: 'Less than 1 ton Delivery Van' },
  { value: 'truck', label: 'Above 1 ton Truck' },
  { value: 'trailer', label: 'Trailer' },
  { value: 'other', label: 'Other' },
];

export interface VendorVehicleDisplayRow {
  registrationNumber: string;
  vehicleType: VendorVehicleType;
  vehicleTypeOther: string | null;
}

/** The seven pre-round-1 registration fields, in the order their rows are shown. */
const LEGACY_VEHICLE_FIELDS: ReadonlyArray<{ field: string; type: VendorVehicleType }> = [
  { field: 'carRegistrationNumber', type: 'car' },
  { field: 'suvBakkieRegistrationNumber', type: 'suv-bakkie' },
  { field: 'panelVanRegistrationNumber', type: 'panel-van' },
  { field: 'deliveryVanRegistrationNumber', type: 'delivery-van' },
  { field: 'truckRegistrationNumber', type: 'truck' },
  { field: 'trailerRegistrationNumber', type: 'trailer' },
  { field: 'otherVehicleRegistrationNumber', type: 'other' },
];

function nonBlankString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function isVehicleType(value: unknown): value is VendorVehicleType {
  return VENDOR_VEHICLE_TYPE_OPTIONS.some((option) => option.value === value);
}

function storedRows(vehicles: readonly unknown[]): VendorVehicleDisplayRow[] {
  const rows: VendorVehicleDisplayRow[] = [];
  for (const entry of vehicles) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (!isVehicleType(record.vehicleType)) continue;
    rows.push({
      registrationNumber: typeof record.registrationNumber === 'string' ? record.registrationNumber : '',
      vehicleType: record.vehicleType,
      vehicleTypeOther: nonBlankString(record.vehicleTypeOther),
    });
  }
  return rows;
}

function legacyRows(submission: Record<string, unknown>): VendorVehicleDisplayRow[] {
  const description = nonBlankString(submission.otherVehicleDescription);
  const rows: VendorVehicleDisplayRow[] = [];
  for (const { field, type } of LEGACY_VEHICLE_FIELDS) {
    const registration = nonBlankString(submission[field]);
    if (type === 'other') {
      if (registration === null && description === null) continue;
      rows.push({
        registrationNumber: registration ?? '',
        vehicleType: 'other',
        vehicleTypeOther: description,
      });
      continue;
    }
    if (registration === null) continue;
    rows.push({ registrationNumber: registration, vehicleType: type, vehicleTypeOther: null });
  }
  return rows;
}

/**
 * The vehicles of one submission as display rows: the `vehicles` array when the document has
 * one, otherwise rows built from the seven deprecated registration fields.
 */
export function vehiclesForDisplay(submission: unknown): VendorVehicleDisplayRow[] {
  if (typeof submission !== 'object' || submission === null) return [];
  const record = submission as Record<string, unknown>;
  if (Array.isArray(record.vehicles)) return storedRows(record.vehicles);
  return legacyRows(record);
}

/** "CA 1 (Car)", "X 9 (Other: Horsebox)" or, with no number, "(Other: Horsebox)". */
export function formatVehicleForDisplay(row: VendorVehicleDisplayRow): string {
  const option = VENDOR_VEHICLE_TYPE_OPTIONS.find((entry) => entry.value === row.vehicleType);
  const typeLabel = option?.label ?? row.vehicleType;
  const detail =
    row.vehicleType === 'other' && row.vehicleTypeOther !== null
      ? `${typeLabel}: ${row.vehicleTypeOther}`
      : typeLabel;
  return row.registrationNumber === '' ? `(${detail})` : `${row.registrationNumber} (${detail})`;
}

/**
 * Validation shared by the server (validateVendorSubmissionInput) and the client mirror.
 * Messages start with the key; row errors lead with the bare cell key, the existing table
 * convention that rawErrorKey() reads, so they place on the vehicles group.
 */
export function validateVehicleEntries(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ['vehicles must be an array'];
  if (value.length > VENDOR_VEHICLE_MAX_ROWS) {
    return [`vehicles must contain at most ${VENDOR_VEHICLE_MAX_ROWS} rows`];
  }
  const errors: string[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      errors.push(`vehicles[${index}] must be an object`);
      return;
    }
    const row = entry as Record<string, unknown>;
    const registration = row.registrationNumber;
    if (typeof registration !== 'string' || registration.trim() === '') {
      errors.push('registrationNumber is required and must be a non-empty string');
    } else if (registration.trim().length > VENDOR_VEHICLE_REGISTRATION_MAX_LENGTH) {
      errors.push(
        `registrationNumber must be at most ${VENDOR_VEHICLE_REGISTRATION_MAX_LENGTH} characters`,
      );
    }
    if (row.vehicleType === undefined || row.vehicleType === '') {
      errors.push('vehicleType is required and must be one of the vehicle types');
    } else if (!isVehicleType(row.vehicleType)) {
      errors.push('vehicleType is invalid');
    } else if (row.vehicleType === 'other') {
      const other = row.vehicleTypeOther;
      if (typeof other !== 'string' || other.trim() === '') {
        errors.push('vehicleTypeOther is required and must be a non-empty string');
      } else if (other.trim().length > VENDOR_VEHICLE_OTHER_MAX_LENGTH) {
        errors.push(`vehicleTypeOther must be at most ${VENDOR_VEHICLE_OTHER_MAX_LENGTH} characters`);
      }
    }
  });
  return errors;
}

/** The stored shape of the vehicles array: trimmed number, type, description or null. */
export function storedVehicleRows(value: unknown): VendorVehicleDisplayRow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((entry) => {
    const row = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    return {
      registrationNumber:
        typeof row.registrationNumber === 'string' ? row.registrationNumber.trim() : '',
      vehicleType: row.vehicleType as VendorVehicleType, // validated by validateVehicleEntries
      vehicleTypeOther:
        row.vehicleType === 'other' ? (nonBlankString(row.vehicleTypeOther) ?? null) : null,
    };
  });
}
