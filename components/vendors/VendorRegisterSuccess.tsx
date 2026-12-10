'use client';

import { useEffect, useRef } from 'react';

import { Button } from '@/components/nos/Button';
import { Card } from '@/components/nos/Card';
import type { VendorRegisterResponseDescription } from '@/lib/vendor-register-response';

// Replaces the form (not a modal) once the submission succeeds. Displays the returned
// confirmation id so a submitter has a reference number to quote if they need to follow up.
interface VendorRegisterSuccessProps {
  descriptor: Extract<VendorRegisterResponseDescription, { kind: 'success' }>;
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

// Logo and product-photo uploads moved onto the Marketing page (round 1 F6): they are staged
// before submission and promoted in the register create, so nothing is uploaded from here.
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
        {descriptor.paymentUrl
          ? 'We have also emailed you this payment link, so you can pay now or later.'
          : 'We will email you a link to pay for your stand.'}
      </p>
      {descriptor.paymentUrl ? (
        <Button as="a" href={descriptor.paymentUrl} data-vendor-register-pay-now="">
          Pay for your stand now
        </Button>
      ) : null}
    </Card>
    </div>
  );
}
