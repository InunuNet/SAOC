'use client';

import { useEffect, useRef } from 'react';

import { Card } from '@/components/nos/Card';
import type { VendorRegisterResponseDescription } from '@/lib/vendor-register-response';
import { VendorMarketingUploadField } from './VendorMarketingUploadField';

// Replaces the form (not a modal) once the submission succeeds. Displays the returned
// confirmation id so a submitter has a reference number to quote if they need to follow up.
interface VendorRegisterSuccessProps {
  descriptor: Extract<VendorRegisterResponseDescription, { kind: 'success' }>;
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

const UPLOAD_SLOTS = [
  { assetSlot: 'logo', label: 'Logo' },
  { assetSlot: 'product-photo-1', label: 'Product photo 1' },
  { assetSlot: 'product-photo-2', label: 'Product photo 2' },
  { assetSlot: 'product-photo-3', label: 'Product photo 3' },
] as const;

// M2 F18 (vendor-gated-registration-flow) -- logo/product-photo uploads happen here, not in
// the register form itself: descriptor.id is the first point in the flow where a real
// submission id exists to upload against, mirroring F7's proof-of-payment out-of-band posture.
// The register 201 also carries descriptor.resumeToken, the vendor's photo link token, which the
// upload API requires for this submission id. Brad, 4 Dec 2026: the logo and the 3 photo slots
// are all optional and none gates registration.
export function VendorRegisterSuccess({ descriptor }: VendorRegisterSuccessProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The form above is gone, so the page is left scrolled to its old bottom: bring the card into
  // view and move focus to its heading, which a screen reader then reads first.
  useEffect(() => {
    const reduceMotion = window.matchMedia(REDUCED_MOTION_QUERY).matches;
    cardRef.current?.scrollIntoView({
      block: 'start',
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div ref={cardRef} className="scroll-mt-[121px]">
    <Card data-vendor-register-success="" className="space-y-4 p-[clamp(20px,3vw,32px)]">
      <h2 ref={headingRef} tabIndex={-1} className="nos-card-title text-ink outline-none">
        Thank you
      </h2>
      <p className="font-sans text-[15px] leading-relaxed text-ink/80">{descriptor.message}</p>
      <dl data-vendor-register-reference-block="" className="space-y-1">
        <dt className="nos-form-label">Confirmation reference</dt>
        <dd
          data-vendor-register-reference=""
          className="font-sans text-[20px] font-semibold tracking-[0.04em] tabular-nums text-ink select-all [overflow-wrap:anywhere]"
        >
          {descriptor.id}
        </dd>
      </dl>
      <p className="font-sans text-[15px] leading-relaxed text-ink/80">
        Please quote this number in any follow-up correspondence.
      </p>
      <p className="font-sans text-[15px] leading-relaxed text-ink/80">
        Our team will review your registration and be in touch.
      </p>

      <div className="space-y-4 border-t border-rule pt-6">
        <h3 className="font-serif font-normal text-[20px] text-ink">Logo and product photos</h3>
        <p className="font-sans text-[14px] text-ink/80">
          Optional: upload your logo and up to three product photos.
        </p>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
          {UPLOAD_SLOTS.map(({ assetSlot, label }) => (
            <VendorMarketingUploadField
              key={assetSlot}
              submissionId={descriptor.id}
              resumeToken={descriptor.resumeToken ?? ''}
              assetSlot={assetSlot}
              label={label}
            />
          ))}
        </div>
      </div>
    </Card>
    </div>
  );
}
