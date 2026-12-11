import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import type { ReactNode } from 'react';

import { STAND_COUNT_BY_SIZE_VALUE } from '@/lib/vendor-order-summary';
import { VENDOR_PACK_UP_NOTE, VENDOR_PACK_UP_OPTIONS } from '@/lib/vendor-pack-up-options';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { VENDOR_REGISTER_STAND_SIZE_RADIO_OPTIONS } from '@/lib/vendor-stand-size-options';
import { VendorRadioGroupField } from './VendorRadioGroupField';
import { VendorSetupSlotFields } from './VendorSetupSlotFields';
import { VendorStandPriceTag } from './VendorStandPriceTag';
import { VendorVehicleRows } from './VendorVehicleRows';

// Lee-Ann's 26 Aug source form, "BOOTH & LOGISTICS" section. M2 F17 (vendor-gated-registration-
// flow) -- boothSize (fixed 3-value radio: single/double/triple) replaces the deprecated-in-place
// free-numeric boothCount input. Round 1 F4: the file exports two parts, the stand size choice
// (Stand page, each size with its price) and the logistics block (Logistics page). Round 1 F5:
// the logistics block is the set-up day and slot, the vehicle rows and the pack-up slot.
// Position, tables and chairs, utilities and staff passes live in their own fieldsets.
interface VendorBoothFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

interface VendorBoothSizeFieldProps extends VendorBoothFieldsetProps {
  /** Per-size prices resolved on the server; null or absent shows the sizes without prices. */
  standPrices?: VendorStandPriceQuote[] | null;
}

/** Price tags by option value; empty when no prices were resolved, so no amount is guessed. */
function priceDetails(
  standPrices: VendorStandPriceQuote[] | null | undefined,
): Record<string, ReactNode> {
  const details: Record<string, ReactNode> = {};
  for (const [value, size] of Object.entries(STAND_COUNT_BY_SIZE_VALUE)) {
    const quote = standPrices?.find((q) => q.size === size);
    if (quote) details[value] = <VendorStandPriceTag quote={quote} />;
  }
  return details;
}

export function VendorBoothFieldset({
  state,
  onFieldChange,
  disabled,
  standPrices,
}: VendorBoothSizeFieldProps) {
  return (
    <VendorRadioGroupField
      fieldKey="boothSize"
      label="Stand size required"
      options={VENDOR_REGISTER_STAND_SIZE_RADIO_OPTIONS}
      optionDetails={priceDetails(standPrices)}
      value={state.boothSize}
      onChange={(v) => onFieldChange('boothSize', v)}
      disabled={disabled}
      required
    />
  );
}

export function VendorVehicleFields({ state, onFieldChange, disabled }: VendorBoothFieldsetProps) {
  return (
    <div className="space-y-5">
      {/* Round 1 F5 -- the set-up day and slot and the vehicle rows replace the 7 fixed
          registration inputs and the load-in text field. Pack-up is a two-option day choice
          (Sunday from 4:30 pm, Monday by 12 pm) stored as its label text in loadOutSlot; older
          free-text values still display as stored. Optional, like the set-up day. */}
      <VendorSetupSlotFields state={state} onFieldChange={onFieldChange} disabled={disabled} />
      <VendorVehicleRows
        value={state.vehicles}
        onChange={(rows) => onFieldChange('vehicles', rows)}
        disabled={disabled}
      />
      <VendorRadioGroupField
        fieldKey="loadOutSlot"
        label="When will you pack up?"
        hint={VENDOR_PACK_UP_NOTE}
        stacked
        options={[...VENDOR_PACK_UP_OPTIONS]}
        value={state.loadOutSlot}
        onChange={(v) => onFieldChange('loadOutSlot', v)}
        disabled={disabled}
        required={false}
      />
    </div>
  );
}
