import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorFormField } from './VendorFormField';

// M2 F16 (vendor-gated-registration-flow) -- Online Presence: website plus the five social
// handles, replacing the single socialMediaHandle input. Round 1 F4 moves them out of
// VendorContactFieldset.tsx onto the Marketing page, under their own "Online presence" heading.
// The source doc's own platform spelling for the TikTok row is a typo, corrected here.
interface VendorOnlinePresenceFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

type HandleKey =
  | 'facebookHandle'
  | 'instagramHandle'
  | 'tiktokHandle'
  | 'youtubeHandle'
  | 'otherSocialMediaHandle';

const HANDLE_FIELDS: Array<{ key: HandleKey; label: string }> = [
  { key: 'facebookHandle', label: 'Facebook' },
  { key: 'instagramHandle', label: 'Instagram' },
  { key: 'tiktokHandle', label: 'TikTok' },
  { key: 'youtubeHandle', label: 'YouTube' },
  { key: 'otherSocialMediaHandle', label: 'Other social media handle/link' },
];

export function VendorOnlinePresenceFieldset({
  state,
  onFieldChange,
  disabled,
}: VendorOnlinePresenceFieldsetProps) {
  return (
    <div className="space-y-5">
      <VendorFormField
        fieldKey="website"
        autoComplete="url"
        label="Website"
        htmlType="url"
        value={state.website}
        onChange={(v) => onFieldChange('website', v)}
        disabled={disabled}
        required={false}
        maxLength={300}
      />
      {HANDLE_FIELDS.map(({ key, label }) => (
        <VendorFormField
          key={key}
          fieldKey={key}
          label={label}
          htmlType="text"
          value={state[key]}
          onChange={(v) => onFieldChange(key, v)}
          disabled={disabled}
          required={false}
          maxLength={200}
        />
      ))}
    </div>
  );
}
