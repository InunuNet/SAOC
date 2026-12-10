import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorFormField } from './VendorFormField';
import { VendorPrimaryContactFieldset } from './VendorPrimaryContactFieldset';

// Step 2 ("Contacts") of the stepped registration form: the primary and accounts contacts plus
// the emergency contact, moved here unchanged from VendorContactFieldset.tsx. No own heading;
// the step panel carries it.
interface VendorContactsFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

export function VendorContactsFieldset({
  state,
  onFieldChange,
  disabled,
}: VendorContactsFieldsetProps) {
  return (
    <div className="space-y-5">
      <VendorPrimaryContactFieldset state={state} onFieldChange={onFieldChange} disabled={disabled} />

      <p className="font-sans text-[14px] text-muted">
        The emergency contact should preferably be someone other than the primary vendor contact.
      </p>
      <VendorFormField
        fieldKey="emergencyContactName"
        autoComplete="section-emergency name"
        label="Emergency contact full name"
        htmlType="text"
        value={state.emergencyContactName}
        onChange={(v) => onFieldChange('emergencyContactName', v)}
        disabled={disabled}
        required
        maxLength={150}
      />
      <VendorFormField
        fieldKey="emergencyContactRelationship"
        label="Relationship to vendor"
        htmlType="text"
        value={state.emergencyContactRelationship}
        onChange={(v) => onFieldChange('emergencyContactRelationship', v)}
        disabled={disabled}
        required={false}
        maxLength={100}
      />
      <VendorFormField
        fieldKey="emergencyContactCellPhone"
        autoComplete="section-emergency tel"
        label="Emergency contact cell phone number"
        htmlType="tel"
        value={state.emergencyContactCellPhone}
        onChange={(v) => onFieldChange('emergencyContactCellPhone', v)}
        disabled={disabled}
        required
        maxLength={30}
      />
    </div>
  );
}
