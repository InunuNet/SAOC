import type { VendorRegisterResponseDescription } from '@/lib/vendor-register-response';
import { VendorMarketingUploadField } from './VendorMarketingUploadField';

// Replaces the fieldsets (not a modal) once the submission succeeds. Displays the returned
// confirmation id so a submitter has a reference number to quote if they need to follow up.
interface VendorRegisterSuccessProps {
  descriptor: Extract<VendorRegisterResponseDescription, { kind: 'success' }>;
}

// M2 F18 (vendor-gated-registration-flow) -- logo/product-photo uploads happen here, not in
// the register form itself: descriptor.id is the first point in the flow where a real
// submission id exists to upload against, mirroring F7's proof-of-payment out-of-band posture.
// The register 201 also carries descriptor.resumeToken, the vendor's photo link token, which the
// upload API requires for this submission id.
export function VendorRegisterSuccess({ descriptor }: VendorRegisterSuccessProps) {
  return (
    <div role="status" className="space-y-3 border border-rule bg-parchment p-8">
      <h3 className="font-serif font-normal text-[22px] text-ink">Thank you</h3>
      <p className="font-sans text-[15px] leading-relaxed text-ink/80">{descriptor.message}</p>
      <p className="font-sans text-[15px] leading-relaxed text-ink/80">
        Your confirmation reference is{' '}
        <span className="font-mono text-[14px] font-medium text-ink">{descriptor.id}</span>. Please
        quote this number in any follow-up correspondence.
      </p>

      <div className="space-y-4 border-t border-rule pt-6">
        {/* Brad, 4 Dec 2026: "make them optional like the logo". The source doc's "Please attach
            3 Product Photographs" is the same wording as the logo, so the logo and the 3 photo
            slots (0 to 3 uploaded) are all optional and none gates registration. Placement stays
            post-submission (no submission id exists any earlier, mirroring F7). */}
        <p className="font-sans text-[14px] text-ink/80">Optional: upload your logo.</p>
        <VendorMarketingUploadField
          submissionId={descriptor.id}
          resumeToken={descriptor.resumeToken ?? ''}
          assetSlot="logo"
          label="Logo"
        />
        <VendorMarketingUploadField
          submissionId={descriptor.id}
          resumeToken={descriptor.resumeToken ?? ''}
          assetSlot="product-photo-1"
          label="Product photo 1"
        />
        <VendorMarketingUploadField
          submissionId={descriptor.id}
          resumeToken={descriptor.resumeToken ?? ''}
          assetSlot="product-photo-2"
          label="Product photo 2"
        />
        <VendorMarketingUploadField
          submissionId={descriptor.id}
          resumeToken={descriptor.resumeToken ?? ''}
          assetSlot="product-photo-3"
          label="Product photo 3"
        />
      </div>
    </div>
  );
}
