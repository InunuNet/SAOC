import { CircleAlert } from 'lucide-react';

import { humaniseFieldError, type VendorRegisterResponseDescription } from '@/lib/vendor-register-response';

// Renders validation-error/rate-limited/error descriptor kinds above the fieldsets. Returns
// null for kind 'success' (VendorRegisterSuccess replaces the whole form) and for
// 'session-expired' (the re-entry panel above the form carries that message).
interface VendorRegisterStatusBannerProps {
  descriptor: VendorRegisterResponseDescription;
}

const bannerClass = 'space-y-2 rounded-sm border-2 border-[var(--status-error)] p-4';
const headingClass = 'flex items-start gap-2 font-sans text-[16px] font-medium text-[var(--status-error)]';
const listClass = 'list-disc space-y-1 pl-5 font-sans text-[16px] text-ink';

export function VendorRegisterStatusBanner({ descriptor }: VendorRegisterStatusBannerProps) {
  if (descriptor.kind === 'success' || descriptor.kind === 'session-expired') {
    return null;
  }

  return (
    <div role="alert" className={bannerClass}>
      <p className={headingClass}>
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span>{descriptor.message}</span>
      </p>

      {descriptor.kind === 'validation-error' ? (
        <ul className={listClass}>
          {descriptor.fieldErrors.map((message) => (
            <li key={message}>{humaniseFieldError(message)}</li>
          ))}
        </ul>
      ) : null}

      {descriptor.kind === 'rate-limited' ? (
        <p className="font-sans text-[16px] text-ink">
          Please try again in {descriptor.retryAfterLabel}.
        </p>
      ) : null}
    </div>
  );
}
