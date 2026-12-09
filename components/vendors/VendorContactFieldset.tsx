import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorBusinessIdentityFieldset } from './VendorBusinessIdentityFieldset';

// Lee-Ann's source form, section 1, "Vendor & business details": business identity, registration
// and address. Round 1 F4 moves the website and the five social handles to
// VendorOnlinePresenceFieldset.tsx (Marketing page); the identity and address fields themselves
// live in VendorBusinessIdentityFieldset.tsx to keep each component under this project's
// 150-line convention.
interface VendorContactFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

export function VendorContactFieldset({ state, onFieldChange, disabled }: VendorContactFieldsetProps) {
  return (
    <div className="space-y-5">
      <VendorBusinessIdentityFieldset state={state} onFieldChange={onFieldChange} disabled={disabled} />
    </div>
  );
}
