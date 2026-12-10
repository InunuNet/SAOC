import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import {
  BIO_MAX_CHARACTERS,
  BIO_MAX_WORDS,
  BIO_MIN_WORDS,
  countBioWords,
  isBioWordCountInBounds,
} from '@/lib/vendor-bio';
import { MARKETING_PERMISSION_OPTIONS } from '@/lib/vendor-marketing-permission-options';
import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorFormField, vendorFieldHintClass } from './VendorFormField';
import { VendorStagedMarketingAssetField } from './VendorStagedMarketingAssetField';
import { VendorRadioGroupField } from './VendorRadioGroupField';

// Lee-Ann's 26 Aug source form, "MARKETING" section. M2 F18 (vendor-gated-registration-flow)
// -- bio gets a live word-count indicator (20-100 words, mirrors the server-side
// validateBioWordCount() bounds in lib/vendor-submissions.ts); marketingPermission is a new
// 2-option radio. Round 1 F6: the optional logo and product-photo uploads sit here, staged under
// the verified application and promoted when the registration is created.
interface VendorMarketingFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

const UPLOAD_SLOTS = [
  { assetSlot: 'logo', label: 'Logo' },
  { assetSlot: 'product-photo-1', label: 'Product photo 1' },
  { assetSlot: 'product-photo-2', label: 'Product photo 2' },
  { assetSlot: 'product-photo-3', label: 'Product photo 3' },
] as const;

/** Plain reason for the question, shown under Lee-Ann's marketing paragraph (Brad, 11 Dec 2026). */
export const MARKETING_WHY_WE_ASK =
  'Why we ask: if you say yes, we can promote your business in our posts on Facebook, Instagram and other social media, and in printed material for the show. If you say no, your business is still listed on the show website\'s vendor page, but nothing more.';

export function VendorMarketingFieldset({ state, onFieldChange, disabled }: VendorMarketingFieldsetProps) {
  const bioWordCount = countBioWords(state.bio);
  const bioInBounds = isBioWordCountInBounds(state.bio);
  const assetsError = useVendorFieldError('marketingAssets');

  return (
    <div className="space-y-5">
      <p className={vendorFieldHintClass}>{MARKETING_WHY_WE_ASK}</p>
      <VendorRadioGroupField
        fieldKey="marketingPermission"
        label="Marketing permission"
        options={MARKETING_PERMISSION_OPTIONS}
        value={state.marketingPermission}
        onChange={(v) => onFieldChange('marketingPermission', v)}
        disabled={disabled}
        required={false}
      />

      <VendorFormField
        fieldKey="bio"
        label={`Short vendor bio/description for the website and show programme (${BIO_MIN_WORDS}–${BIO_MAX_WORDS} words)`}
        htmlType="textarea"
        value={state.bio}
        onChange={(v) => onFieldChange('bio', v)}
        disabled={disabled}
        required={false}
        maxLength={BIO_MAX_CHARACTERS}
      />
      <p
        aria-live="polite"
        className={`font-sans text-[14px] ${bioWordCount === 0 || bioInBounds ? 'text-ink' : 'text-[var(--status-error)]'}`}
      >
        {bioWordCount} word{bioWordCount === 1 ? '' : 's'} (needs {BIO_MIN_WORDS}–{BIO_MAX_WORDS})
      </p>

      <div
        id="vendor-register-marketingAssets"
        role="group"
        aria-labelledby="vendor-register-marketingAssets-heading"
        aria-describedby={assetsError ? 'vendor-register-marketingAssets-error' : undefined}
        className="space-y-4"
      >
        <h3
          id="vendor-register-marketingAssets-heading"
          className="font-serif font-normal text-[20px] text-ink"
        >
          Logo and product photos
        </h3>
        <p className="font-sans text-[16px] text-ink">
          Optional: upload your logo and up to three product photos.
        </p>
        <p className="font-sans text-[16px] text-ink">
          Press Choose image under a slot, then pick a photo from your phone or computer. Each photo
          can be up to 5 MB.
        </p>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
          {UPLOAD_SLOTS.map(({ assetSlot, label }) => (
            <VendorStagedMarketingAssetField
              key={assetSlot}
              assetSlot={assetSlot}
              label={label}
              value={state.marketingAssets[assetSlot]}
              onChange={(value) =>
                onFieldChange('marketingAssets', (latest) => ({ ...latest, [assetSlot]: value }))
              }
              disabled={disabled}
            />
          ))}
        </div>
        {assetsError ? (
          <p
            id="vendor-register-marketingAssets-error"
            role="alert"
            className="font-sans text-[14px] text-[var(--status-error)]"
          >
            {assetsError}
          </p>
        ) : null}
      </div>
    </div>
  );
}
