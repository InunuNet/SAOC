'use client';

import { useEffect, useRef } from 'react';

import type { VendorVehicleFormRow } from '@/lib/vendor-register-form-payload';
import {
  VENDOR_VEHICLE_MAX_ROWS,
  VENDOR_VEHICLE_OTHER_MAX_LENGTH,
  VENDOR_VEHICLE_REGISTRATION_MAX_LENGTH,
  VENDOR_VEHICLE_TYPE_OPTIONS,
} from '@/lib/vendor-vehicles';
import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorOptionalMark } from './VendorRegisterUiContext';
import {
  vendorFieldErrorClass,
  vendorFieldInputClass,
  vendorFieldInputErrorClass,
  vendorFieldLabelClass,
} from './VendorFormField';

// Round 1 F5 -- repeating vehicle rows (registration number, type, description for "Other").
// One empty row shows when the state holds none; that row is UI until the vendor types.
interface VendorVehicleRowsProps {
  value: VendorVehicleFormRow[];
  onChange: (rows: VendorVehicleFormRow[]) => void;
  disabled: boolean;
}

const EMPTY_ROW: VendorVehicleFormRow = { registrationNumber: '', vehicleType: '', vehicleTypeOther: '' };

const GROUP_ID = 'vendor-register-vehicles';
const ERROR_ID = `${GROUP_ID}-error`;
const buttonClass =
  'min-h-11 rounded-sm border border-ink/40 bg-ivory px-4 py-2 font-sans text-[14px] font-semibold text-ink transition-colors hover:bg-bone focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:cursor-not-allowed disabled:opacity-50';

function registrationInputId(index: number): string {
  return `${GROUP_ID}-${index}-registrationNumber`;
}

export function VendorVehicleRows({ value, onChange, disabled }: VendorVehicleRowsProps) {
  const error = useVendorFieldError('vehicles');
  const rows = value.length === 0 ? [EMPTY_ROW] : value;
  const focusIndex = useRef<number | null>(null);

  useEffect(() => {
    if (focusIndex.current === null) return;
    document.getElementById(registrationInputId(focusIndex.current))?.focus();
    focusIndex.current = null;
  });

  function updateRow(index: number, patch: Partial<VendorVehicleFormRow>) {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  function addRow() {
    focusIndex.current = rows.length;
    onChange([...rows, { ...EMPTY_ROW }]);
  }

  function removeRow(index: number) {
    focusIndex.current = index - 1;
    onChange(rows.filter((_, i) => i !== index));
  }

  const inputClass = error
    ? `${vendorFieldInputClass} ${vendorFieldInputErrorClass} w-full`
    : `${vendorFieldInputClass} w-full`;

  return (
    <fieldset
      id={GROUP_ID}
      className="space-y-3"
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? ERROR_ID : undefined}
    >
      <legend className={vendorFieldLabelClass}>
        Vehicles
        <VendorOptionalMark required={false} />
      </legend>
      {rows.map((row, index) => {
        const base = `${GROUP_ID}-${index}`;
        return (
          <div key={index} className="grid grid-cols-1 gap-3 border border-rule-soft p-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className={vendorFieldLabelClass} htmlFor={registrationInputId(index)}>
                Registration number
              </label>
              <input
                id={registrationInputId(index)}
                type="text"
                value={row.registrationNumber}
                onChange={(e) => updateRow(index, { registrationNumber: e.target.value })}
                disabled={disabled}
                placeholder="e.g. CA 123-456"
                maxLength={VENDOR_VEHICLE_REGISTRATION_MAX_LENGTH}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? ERROR_ID : undefined}
                className={inputClass}
              />
            </div>
            <div className="space-y-1.5">
              <label className={vendorFieldLabelClass} htmlFor={`${base}-vehicleType`}>
                Vehicle type
              </label>
              <select
                id={`${base}-vehicleType`}
                value={row.vehicleType}
                onChange={(e) => updateRow(index, { vehicleType: e.target.value })}
                disabled={disabled}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? ERROR_ID : undefined}
                className={inputClass}
              >
                <option value="">Select a vehicle type</option>
                {VENDOR_VEHICLE_TYPE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            {row.vehicleType === 'other' ? (
              <div className="space-y-1.5 sm:col-span-2">
                <label className={vendorFieldLabelClass} htmlFor={`${base}-vehicleTypeOther`}>
                  Other vehicle description
                </label>
                <input
                  id={`${base}-vehicleTypeOther`}
                  type="text"
                  value={row.vehicleTypeOther}
                  onChange={(e) => updateRow(index, { vehicleTypeOther: e.target.value })}
                  disabled={disabled}
                  maxLength={VENDOR_VEHICLE_OTHER_MAX_LENGTH}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? ERROR_ID : undefined}
                  className={inputClass}
                />
              </div>
            ) : null}
            {index > 0 ? (
              <button
                type="button"
                onClick={() => removeRow(index)}
                disabled={disabled}
                aria-label={`Remove vehicle ${index + 1}`}
                className={`${buttonClass} sm:col-span-2 sm:w-fit`}
              >
                Remove
              </button>
            ) : null}
          </div>
        );
      })}
      {rows.length < VENDOR_VEHICLE_MAX_ROWS ? (
        <button type="button" onClick={addRow} disabled={disabled} className={buttonClass}>
          + Add another vehicle
        </button>
      ) : null}
      {error ? (
        <p id={ERROR_ID} className={vendorFieldErrorClass}>
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
