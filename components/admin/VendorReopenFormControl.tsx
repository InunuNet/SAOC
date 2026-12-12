'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { createSingleFlight } from '@/lib/ticket-void-request';
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from './tokens';

const OPEN_LABEL = 'Reopen form for corrections';
const CONFIRM_LABEL = 'Reopen and email vendor';
const CANCEL_LABEL = 'Cancel';
const FAILURE_TEXT = 'The form could not be reopened. Nothing was changed. Please try again.';
const DONE_TEXT = 'The form is reopened and the vendor has been emailed a new code.';
const CONFIRM_NOTE =
  'The vendor gets a new code by email and can correct their details once. Their stand size, tables, chairs and gas equipment stay as they are.';

const CONFLICT_STATUS = 409;

/** A string field of a JSON body, or '' when the body has none. */
function stringField(body: unknown, key: string): string {
  if (typeof body !== 'object' || body === null || !(key in body)) return '';
  const value: unknown = Reflect.get(body, key);
  return typeof value === 'string' ? value : '';
}

interface Props {
  /** The vendor submission id. */
  submissionId: string;
}

/** Two-step admin button: reopen a registered vendor's form so they can correct their details. */
export function VendorReopenFormControl({ submissionId }: Props) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const runSingle = useRef(createSingleFlight()).current;

  async function submit() {
    const outcome = await runSingle(async () => {
      setBusy(true);
      setMessage('');
      try {
        const response = await fetch(`/api/admin/vendors/${encodeURIComponent(submissionId)}/reopen-form`, {
          method: 'POST',
        });
        const body: unknown = await response.json().catch(() => ({}));
        return {
          ok: response.ok,
          emailError: stringField(body, 'emailError'),
          // A refusal (409) names its reason in plain words and says nothing was changed.
          refusal: response.status === CONFLICT_STATUS ? stringField(body, 'error') : '',
        };
      } catch {
        return { ok: false, emailError: '', refusal: '' };
      } finally {
        setBusy(false);
      }
    });
    if (outcome === null) return;
    setFailed(!outcome.ok);
    setMessage(outcome.ok ? outcome.emailError || DONE_TEXT : outcome.refusal || FAILURE_TEXT);
    if (outcome.ok) {
      setConfirming(false);
      router.refresh();
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p role={failed ? 'alert' : 'status'} className={message ? 'font-sans text-[14px] text-ink' : 'sr-only'}>
        {message}
      </p>
      {confirming ? (
        <>
          <p className="font-sans text-[14px] text-muted">{CONFIRM_NOTE}</p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy}
              aria-busy={busy}
              className={BUTTON_PRIMARY}
            >
              {CONFIRM_LABEL}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={busy}
              className={BUTTON_SECONDARY}
            >
              {CANCEL_LABEL}
            </button>
          </div>
        </>
      ) : (
        <div>
          <button type="button" onClick={() => setConfirming(true)} className={BUTTON_SECONDARY}>
            {OPEN_LABEL}
          </button>
        </div>
      )}
    </div>
  );
}
