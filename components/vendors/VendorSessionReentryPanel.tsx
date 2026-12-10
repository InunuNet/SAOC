'use client';

import { useState } from 'react';
import Link from 'next/link';
import { CircleAlert } from 'lucide-react';

import { Button } from '@/components/nos/Button';
import { SESSION_EXPIRED_MESSAGE } from '@/lib/vendor-register-response';
import { VendorFormField } from './VendorFormField';

// The registration session lasts four hours. When it ends mid-form (a 403 on submit or on a file
// upload) the form keeps every answer and shows this panel instead of sending the vendor back to
// the start: business name and 4-digit code again, POSTed to the same verify-code route that set
// the first session. That response sets the new HttpOnly cookie; this panel never touches it and
// never calls router.refresh() (a refresh would remount the form and lose what is typed).
// It sits outside the registration <form>, so its own <form> is never nested.
const VERIFY_CODE_URL = '/api/vendors/register/verify-code';
const CODE_LENGTH = 4;
const GENERIC_ERROR = 'Something went wrong. Please try again.';
const NETWORK_ERROR = 'Failed to reach the server. Please try again.';
const CODE_FIELD_ID = 'vendor-register-reentry-code';

interface VendorSessionReentryPanelProps {
  /** The business name already typed on the form; the vendor can correct it. */
  initialBusinessName: string;
  /** Called once the server has accepted the code and set the new session cookie. */
  onVerified: () => void;
}

export function VendorSessionReentryPanel({
  initialBusinessName,
  onVerified,
}: VendorSessionReentryPanelProps) {
  const [businessName, setBusinessName] = useState(initialBusinessName);
  const [codeId, setCodeId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(VERIFY_CODE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessName, codeId }),
      });
      const body = (await res.json().catch(() => undefined)) as
        | { ok?: boolean; error?: string }
        | undefined;
      if (res.ok && body?.ok) {
        onVerified();
        return;
      }
      setError(body?.error ?? GENERIC_ERROR);
    } catch {
      setError(NETWORK_ERROR);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      method="post"
      onSubmit={handleSubmit}
      noValidate
      data-vendor-session-reentry=""
      aria-labelledby="vendor-register-reentry-heading"
      className="space-y-4 border-2 border-primary bg-parchment p-5"
    >
      <h2 id="vendor-register-reentry-heading" className="font-serif font-normal text-[20px] text-ink">
        Enter your code again
      </h2>
      <p role="status" className="font-sans text-[16px] leading-relaxed text-ink">
        {SESSION_EXPIRED_MESSAGE}
      </p>
      {error ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-sm border-2 border-[var(--status-error)] p-4 font-sans text-[16px] font-medium text-[var(--status-error)]"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </p>
      ) : null}
      <VendorFormField
        fieldKey="reentry-business-name"
        label="Business name"
        htmlType="text"
        value={businessName}
        onChange={setBusinessName}
        disabled={busy}
        required
        maxLength={200}
      />
      <div className="space-y-1.5">
        <label htmlFor={CODE_FIELD_ID} className="nos-form-label">
          4-digit code
        </label>
        <input
          id={CODE_FIELD_ID}
          name="codeId"
          type="text"
          inputMode="numeric"
          pattern="\d{4}"
          maxLength={CODE_LENGTH}
          required
          value={codeId}
          onChange={(e) => setCodeId(e.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH))}
          disabled={busy}
          placeholder="0000"
          className="w-full rounded-sm border border-muted bg-ivory px-3.5 py-2.5 font-sans text-[15px] tracking-[0.3em] text-ink placeholder:text-muted outline-none transition-colors focus:border-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60"
        />
      </div>
      <Button type="submit" disabled={busy}>
        {busy ? 'Checking…' : 'Continue'}
      </Button>
      <p className="font-sans text-[16px] leading-relaxed text-ink">
        Cannot find your code?{' '}
        <Link href="/national-show/contact" className="underline underline-offset-4 text-primary-800">
          Contact the show office
        </Link>
        .
      </p>
    </form>
  );
}
