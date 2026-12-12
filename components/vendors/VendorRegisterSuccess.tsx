'use client';

import { useEffect, useRef } from 'react';

import { Button } from '@/components/nos/Button';
import { Card } from '@/components/nos/Card';
import type { VendorRegisterResponseDescription } from '@/lib/vendor-register-response';

// Replaces the form (not a modal) once the submission succeeds. The vendor is told the business
// name the registration is under: that is what they can say on the phone, not the 20-character
// id, which the admin can find by business name.
interface VendorRegisterSuccessProps {
  descriptor: Extract<VendorRegisterResponseDescription, { kind: 'success' }>;
  businessName: string;
  /** Correction mode: the registration was updated; nothing is paid. */
  editMode?: boolean;
}

const EMAIL_NOT_SENT_MESSAGE =
  'We could not email you the payment link just now. Use the button below to pay. The office has been told.';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

// Logo and product-photo uploads moved onto the Marketing page (round 1 F6): they are staged
// before submission and promoted in the register create, so nothing is uploaded from here.
export function VendorRegisterSuccess({
  descriptor,
  businessName,
  editMode = false,
}: VendorRegisterSuccessProps) {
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
        {editMode ? 'Corrections sent' : 'Registration sent'}
      </h2>
      <p className="font-sans text-[16px] leading-relaxed text-ink">
        {editMode
          ? 'Thank you. Your registration has been updated and the office has been told.'
          : descriptor.message}
      </p>
      {businessName.trim() !== '' ? (
        <p data-vendor-register-reference="" className="font-sans text-[16px] leading-relaxed text-ink">
          Registered under <strong className="font-semibold">{businessName.trim()}</strong>. If you
          phone or email us, give us this business name.
        </p>
      ) : null}
      {editMode ? null : (
      <p className="font-sans text-[16px] leading-relaxed text-ink">
        {descriptor.paymentUrl
          ? descriptor.paymentLinkEmailed
            ? 'We have also emailed you this payment link, so you can pay now or later.'
            : EMAIL_NOT_SENT_MESSAGE
          : 'We will email you a link to pay for your stand.'}
      </p>
      )}
      {!editMode && descriptor.paymentUrl ? (
        <Button as="a" href={descriptor.paymentUrl} data-vendor-register-pay-now="">
          Pay for your stand now
        </Button>
      ) : null}
    </Card>
    </div>
  );
}
