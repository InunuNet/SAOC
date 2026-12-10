// Sending a registration can take around ten seconds. The live region is always mounted and
// empty until sending starts, so a screen reader announces the text when it appears.
export const SUBMITTING_NOTE =
  'Sending your registration. This can take up to 15 seconds. Please keep this page open.';

export function VendorRegisterSubmittingNote({ submitting }: { submitting: boolean }) {
  return (
    <p
      role="status"
      aria-live="polite"
      data-vendor-register-submitting-note=""
      className="font-sans text-[16px] leading-relaxed text-ink"
    >
      {submitting ? SUBMITTING_NOTE : ''}
    </p>
  );
}
