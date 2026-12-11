'use client';

import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';

import type { VendorMarketingAssetFormValue } from '@/lib/vendor-register-form-payload';
import {
  MARKETING_ASSET_ALLOWED_MIME_TYPES,
  MARKETING_ASSET_MAX_BYTES,
} from '@/lib/vendor-marketing-upload';
import { useVendorRegisterUi } from './VendorRegisterUiContext';

// Round 1 F6 (ADR-4) -- one optional logo/product-photo slot on the Marketing page. The file is
// POSTed to /api/vendors/register/marketing-asset (staging, gated by the registration session
// cookie), which returns a ref; only that ref and the file name are kept in the form state.
// Remove clears the slot in the form only: the staged object is dropped when the registration
// succeeds, or is left unreferenced and never promoted.
interface VendorStagedMarketingAssetFieldProps {
  assetSlot: 'logo' | 'product-photo-1' | 'product-photo-2' | 'product-photo-3';
  label: string;
  value: VendorMarketingAssetFormValue | null;
  onChange: (value: VendorMarketingAssetFormValue | null) => void;
  disabled?: boolean;
}

const ALLOWED_MIME_TYPES: readonly string[] = MARKETING_ASSET_ALLOWED_MIME_TYPES;
const BYTES_PER_MB = 1024 * 1024;
const MAX_MB = MARKETING_ASSET_MAX_BYTES / BYTES_PER_MB;
export const PHOTO_TOO_LARGE_MESSAGE = `This photo is too large (over ${MAX_MB} MB). Please choose a smaller photo, or take a screenshot of it and upload that.`;
const SESSION_ENDED_UPLOAD_MESSAGE = 'Your registration session has ended. Enter your code again above, then choose the photo again.';

const TRIGGER_CLASS =
  'inline-flex min-h-[50px] cursor-pointer items-center justify-center rounded-[length:var(--radius-button)] border-[length:var(--border-primary)] border-primary bg-transparent px-[26px] py-[14px] font-sans text-[14px] font-bold uppercase leading-none tracking-[0.12em] text-ink transition-colors duration-150 hover:bg-primary/5 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--ring-focus)] peer-disabled:cursor-not-allowed peer-disabled:opacity-60';

const WRONG_TYPE_MESSAGE = 'Please choose a JPEG, PNG, or WEBP image.';

/** What is wrong with a chosen photo, or null when it can be uploaded. Checked before any upload. */
export function photoFileProblem(mimeType: string, sizeBytes: number): string | null {
  if (!ALLOWED_MIME_TYPES.includes(mimeType)) return WRONG_TYPE_MESSAGE;
  if (sizeBytes > MARKETING_ASSET_MAX_BYTES) return PHOTO_TOO_LARGE_MESSAGE;
  return null;
}

type UploadStatus = 'idle' | 'uploading' | 'success' | 'error';

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // data URLs are "data:<mime>;base64,<payload>" -- strip the prefix.
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function VendorStagedMarketingAssetField({
  assetSlot,
  label,
  value,
  onChange,
  disabled = false,
}: VendorStagedMarketingAssetFieldProps) {
  const [status, setStatus] = useState<UploadStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { onSessionExpired } = useVendorRegisterUi();
  // The input stays enabled while an upload runs (a disabled input would drop keyboard focus,
  // WCAG 2.4.3), so a second choice is refused here instead.
  const inFlightRef = useRef(false);
  const id = `vendor-register-marketing-upload-${assetSlot}`;
  const labelId = `${id}-label`;

  // The thumbnail's object URL is revoked when it is replaced and when the field unmounts.
  useEffect(() => {
    return () => {
      if (previewUrl) window.URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Clearing the value lets choosing the same file again fire change.
    e.target.value = '';
    if (!file || inFlightRef.current) return;

    // Checked here so a photo the server would refuse is never sent, and the message says what to do.
    const problem = photoFileProblem(file.type, file.size);
    if (problem) {
      setStatus('error');
      setErrorMessage(problem);
      return;
    }

    inFlightRef.current = true;
    setStatus('uploading');
    setErrorMessage(null);

    try {
      const fileBase64 = await readFileAsBase64(file);
      const res = await fetch('/api/vendors/register/marketing-asset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assetSlot,
          fileName: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          fileBase64,
        }),
      });
      const result: unknown = await res.json().catch(() => null);
      const ref =
        typeof result === 'object' && result !== null ? (result as { ref?: unknown }).ref : undefined;
      if (res.ok && typeof ref === 'string') {
        setPreviewUrl(typeof window.URL.createObjectURL === 'function' ? window.URL.createObjectURL(file) : null);
        setStatus('success');
        onChange({ ref, fileName: file.name });
      } else {
        setStatus('error');
        if (res.status === 403) onSessionExpired?.();
        setErrorMessage(
          res.status === 403 ? SESSION_ENDED_UPLOAD_MESSAGE : 'Upload failed. Please try again.',
        );
      }
    } catch {
      setStatus('error');
      setErrorMessage('Upload failed. Please check your connection and try again.');
    } finally {
      inFlightRef.current = false;
    }
  }

  const uploaded = value !== null;
  const fileName = value?.fileName ?? null;

  function handleRemove() {
    setPreviewUrl(null);
    setStatus('idle');
    setErrorMessage(null);
    onChange(null);
    // The Remove button unmounts with the value, so focus moves to this slot's file input.
    if (inputRef.current) inputRef.current.value = '';
    inputRef.current?.focus();
  }

  const statusText =
    status === 'uploading'
      ? `Uploading ${label}…`
      : status === 'success'
        ? `${label} uploaded.`
        : '';

  return (
    <div
      data-upload-slot={assetSlot}
      role="group"
      aria-labelledby={labelId}
      className="space-y-2"
    >
      <label id={labelId} htmlFor={id} className="nos-form-label">
        {label}
      </label>
      <div
        className={`flex min-h-[160px] flex-col items-start justify-between gap-3 rounded-[var(--radius-button)] bg-parchment p-4 ${
          status === 'error'
            ? 'border-2 border-[var(--status-error)]'
            : 'border border-[var(--muted)]'
        }`}
      >
        {previewUrl ? (
          // A local blob preview of the file just uploaded; next/image cannot optimise a blob URL.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={previewUrl} alt="" className="h-20 w-20 rounded-sm object-cover" />
        ) : null}
        {uploaded && fileName ? (
          <p className="flex min-w-0 max-w-full items-center gap-2 font-sans text-[14px] text-ink">
            <CircleCheck aria-hidden="true" className="size-4 shrink-0" />
            <span className="truncate" title={fileName}>
              {fileName}
            </span>
            <span className="shrink-0 font-semibold">Uploaded</span>
          </p>
        ) : null}
        <input
          id={id}
          ref={inputRef}
          type="file"
          accept={ALLOWED_MIME_TYPES.join(',')}
          onChange={handleFileChange}
          disabled={disabled}
          aria-busy={status === 'uploading'}
          className="peer sr-only"
        />
        <label htmlFor={id} className={TRIGGER_CLASS}>
          {uploaded ? 'Replace' : 'Choose image'}
        </label>
        {uploaded ? (
          <button
            type="button"
            onClick={handleRemove}
            disabled={disabled || status === 'uploading'}
            className="font-sans text-[14px] font-semibold text-ink underline underline-offset-2 disabled:opacity-60"
          >
            Remove
          </button>
        ) : null}
        <p className="font-sans text-[14px] text-ink">
          JPEG, PNG or WEBP, up to {MAX_MB} MB
        </p>
      </div>
      <p role="status" aria-live="polite" data-upload-status className="font-sans text-[14px] text-ink">
        {statusText}
      </p>
      {status === 'error' && errorMessage ? (
        <p role="alert" className="flex items-start gap-2 font-sans text-[14px] text-[var(--status-error)]">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{errorMessage}</span>
        </p>
      ) : null}
    </div>
  );
}
