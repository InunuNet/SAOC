import {
  isAdjacentBoothVendorNameFieldApplicable,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { BOOTH_TYPE_OPTIONS } from '@/lib/vendor-booth-type-labels';
import { vendorExtraCap, vendorExtraCapHint } from '@/lib/vendor-stand-extras-caps';
import { VendorCountSelectField } from './VendorCountSelectField';
import { VendorFormField } from './VendorFormField';
import { VendorRadioGroupField } from './VendorRadioGroupField';
import { VendorBooleanRadioField } from './VendorBooleanRadioField';

// Stand position fields (Stand requirements section) and the table and chair counts (Tables,
// chairs & display equipment section), split into two exports in round 1 F4 so each sits under
// its own heading. boothSize and the vehicle registration fields stay in VendorBoothFieldset.tsx
// (A31/A32 grep the file directly). Round 1 F1: Lee-Ann's 9 Dec form gives the rates (R400 per
// table, R80 per chair), shown as the field hint.
interface VendorBoothPositionFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

const YES_NO_OPTIONS = [
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

export function VendorBoothPositionFieldset({
  state,
  onFieldChange,
  disabled,
}: VendorBoothPositionFieldsetProps) {
  return (
    <>
      <VendorRadioGroupField
        fieldKey="boothType"
        label="Stand position / row type preference"
        options={BOOTH_TYPE_OPTIONS}
        value={state.boothType}
        onChange={(v) => onFieldChange('boothType', v)}
        disabled={disabled}
        required={false}
      />
      <VendorFormField
        fieldKey="boothPositionRequest"
        label="Stand position request"
        htmlType="text"
        value={state.boothPositionRequest}
        onChange={(v) => onFieldChange('boothPositionRequest', v)}
        disabled={disabled}
        required={false}
        maxLength={300}
      />
      <VendorBooleanRadioField
        fieldKey="adjacentBoothRequested"
        label="Adjacent stand requested?"
        options={YES_NO_OPTIONS}
        value={state.adjacentBoothRequested}
        onChange={(v) => onFieldChange('adjacentBoothRequested', v)}
        disabled={disabled}
        required={false}
      />
      {isAdjacentBoothVendorNameFieldApplicable(state) ? (
        <VendorFormField
          fieldKey="adjacentBoothVendorName"
          label="Adjacent vendor's business name"
          htmlType="text"
          value={state.adjacentBoothVendorName}
          onChange={(v) => onFieldChange('adjacentBoothVendorName', v)}
          disabled={disabled}
          required={false}
          maxLength={200}
        />
      ) : null}
      <VendorFormField
        fieldKey="specialDisplayRequirements"
        label="Special display requirements"
        htmlType="text"
        value={state.specialDisplayRequirements}
        onChange={(v) => onFieldChange('specialDisplayRequirements', v)}
        disabled={disabled}
        required={false}
        maxLength={1000}
      />
    </>
  );
}

export function VendorTablesChairsFields({
  state,
  onFieldChange,
  disabled,
}: VendorBoothPositionFieldsetProps) {
  return (
    <>
      <VendorCountSelectField
        fieldKey="tableCount"
        label="Number of tables required"
        hint={['R400 per table', vendorExtraCapHint(state.boothSize, 'tables')]
          .filter(Boolean)
          .join('. ')}
        max={vendorExtraCap(state.boothSize, 'tables')}
        value={state.tableCount}
        onChange={(v) => onFieldChange('tableCount', v)}
        disabled={disabled}
      />
      <VendorCountSelectField
        fieldKey="chairCount"
        label="Number of chairs required"
        hint={['R80 per chair', vendorExtraCapHint(state.boothSize, 'chairs')]
          .filter(Boolean)
          .join('. ')}
        max={vendorExtraCap(state.boothSize, 'chairs')}
        value={state.chairCount}
        onChange={(v) => onFieldChange('chairCount', v)}
        disabled={disabled}
      />
    </>
  );
}
