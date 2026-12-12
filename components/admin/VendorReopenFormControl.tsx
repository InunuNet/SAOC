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
const CODE_LABEL = 'New code';
const LINK_LABEL = 'Link to the form';

/** The new code and link, shown only when the vendor was not emailed, so the admin can pass them on. */
interface HandOver {
  code: string;
  link: string;
}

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
  const [handOver, setHandOver] = useState<HandOver | null>(null);
  const runSingle = useRef(createSingleFlight()).current;

  async function submit() {
    const outcome = await runSingle(async () => {
      setBusy(true);
      setMessage('');
      setHandOver(null);
      try {
        const response = await fetch(`/api/admin/vendors/${encodeURIComponent(submissionId)}/reopen-form`, {
          method: 'POST',
        });
        const body: unknown = await response.json().catch(() => ({}));
        return {
          ok: response.ok,
          emailError: stringField(body, 'emailError'),
          code: stringField(body, 'registrationCodeId'),
          link: stringField(body, 'registrationLink'),
          // A refusal (409) names its reason in plain words and says nothing was changed.
          refusal: response.status === CONFLICT_STATUS ? stringField(body, 'error') : '',
        };
      } catch {
        return { ok: false, emailError: '', code: '', link: '', refusal: '' };
      } finally {
        setBusy(false);
      }
    });
    if (outcome === null) return;
    setFailed(!outcome.ok);
    setMessage(outcome.ok ? outcome.emailError || DONE_TEXT : outcome.refusal || FAILURE_TEXT);
    if (outcome.ok && outcome.emailError && outcome.code) {
      setHandOver({ code: outcome.code, link: outcome.link });
    }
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
      {handOver ? (
        <dl className="font-sans text-[14px] text-ink">
          <dt className="text-muted">{CODE_LABEL}</dt>
          <dd className="text-[18px] font-semibold tracking-wide">{handOver.code}</dd>
          {handOver.link ? (
            <>
              <dt className="mt-2 text-muted">{LINK_LABEL}</dt>
              <dd className="break-all">
                <a href={handOver.link} className="underline">
                  {handOver.link}
                </a>
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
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
