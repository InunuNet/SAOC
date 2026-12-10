import {
  isElectricalEquipmentApplicable,
  isWastewaterDrainageDetailsFieldApplicable,
  isWaterIntendedUseFieldApplicable,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorCountSelectField } from './VendorCountSelectField';
import { VendorFormField } from './VendorFormField';
import { VendorBooleanRadioField } from './VendorBooleanRadioField';
import { VendorElectricalEquipmentTable } from './VendorElectricalEquipmentTable';

// The "Electricity & water" section: power, the electrical equipment table, water and wastewater.
// M2 F14/F17 (vendor-gated-registration-flow) -- electricalEquipmentEntries replaces the
// deprecated-in-place scalar electrical* fields with a repeating table. Round 1 F4: the
// electrical safety note is now always shown first under the section heading (the panel renders
// it), and the gas table moved to the Compliance page.
interface VendorBoothUtilitiesFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

// Drop-down ceiling for plug points; a larger draft value stays selectable.
const ELECTRICAL_OUTLETS_MAX = 20;

const YES_NO_OPTIONS = [
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

export function VendorBoothUtilitiesFieldset({
  state,
  onFieldChange,
  disabled,
}: VendorBoothUtilitiesFieldsetProps) {
  return (
    <>
      <VendorBooleanRadioField
        fieldKey="powerRequired"
        label="Power required?"
        options={YES_NO_OPTIONS}
        value={state.powerRequired}
        onChange={(v) => onFieldChange('powerRequired', v)}
        disabled={disabled}
        required
      />
      {isElectricalEquipmentApplicable(state) ? (
        <VendorCountSelectField
          fieldKey="electricalOutletsRequired"
          label="Number of electrical outlets required"
          max={ELECTRICAL_OUTLETS_MAX}
          value={state.electricalOutletsRequired}
          onChange={(v) => onFieldChange('electricalOutletsRequired', v)}
          disabled={disabled}
        />
      ) : null}
      {isElectricalEquipmentApplicable(state) ? (
        <VendorElectricalEquipmentTable
          value={state.electricalEquipmentEntries}
          onChange={(rows) => onFieldChange('electricalEquipmentEntries', rows)}
          disabled={disabled}
        />
      ) : null}
      <VendorBooleanRadioField
        fieldKey="waterRequired"
        label="Water access required?"
        options={YES_NO_OPTIONS}
        value={state.waterRequired}
        onChange={(v) => onFieldChange('waterRequired', v)}
        disabled={disabled}
        required={false}
      />
      {isWaterIntendedUseFieldApplicable(state) ? (
        <VendorFormField
          fieldKey="waterIntendedUse"
          label="Intended use of water"
          htmlType="text"
          value={state.waterIntendedUse}
          onChange={(v) => onFieldChange('waterIntendedUse', v)}
          disabled={disabled}
          required={false}
          maxLength={300}
        />
      ) : null}
      <VendorBooleanRadioField
        fieldKey="wastewaterDrainageRequired"
        label="Wastewater / drainage requirement?"
        options={YES_NO_OPTIONS}
        value={state.wastewaterDrainageRequired}
        onChange={(v) => onFieldChange('wastewaterDrainageRequired', v)}
        disabled={disabled}
        required={false}
      />
      {isWastewaterDrainageDetailsFieldApplicable(state) ? (
        <VendorFormField
          fieldKey="wastewaterDrainageDetails"
          label="Wastewater / drainage details"
          htmlType="text"
          value={state.wastewaterDrainageDetails}
          onChange={(v) => onFieldChange('wastewaterDrainageDetails', v)}
          disabled={disabled}
          required={false}
          maxLength={500}
        />
      ) : null}
    </>
  );
}
