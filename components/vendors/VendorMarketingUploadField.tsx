'use client';

import { useEffect, useState } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';

import {
  MARKETING_ASSET_ALLOWED_MIME_TYPES,
  MARKETING_ASSET_MAX_BYTES,
} from '@/lib/vendor-marketing-upload';

// M2 F18 (vendor-gated-registration-flow) -- single logo/product-photo upload widget. POSTs
// directly to /api/vendors/[id]/marketing-asset once a submission id exists -- mirrors F7's
// proof-of-payment out-of-band posture (see lib/vendor-register-form-payload.ts's own comment
// on marketingPermission). Rendered from VendorRegisterSuccess.tsx, where descriptor.id (the
// real submission id) is already available -- there is no earlier point in the flow where a
// submission id exists to upload against.
interface VendorMarketingUploadFieldProps {
  submissionId: string;
  /** The vendor's photo link token; the upload API refuses a request without it. */
  resumeToken: string;
  assetSlot: 'logo' | 'product-photo-1' | 'product-photo-2' | 'product-photo-3';
  label: string;
  onUploaded?: () => void;
}

const ALLOWED_MIME_TYPES: readonly string[] = MARKETING_ASSET_ALLOWED_MIME_TYPES;
const BYTES_PER_MB = 1024 * 1024;
const MAX_MB = MARKETING_ASSET_MAX_BYTES / BYTES_PER_MB;

const TRIGGER_CLASS =
  'inline-flex min-h-[50px] cursor-pointer items-center justify-center rounded-[length:var(--radius-button)] border-[length:var(--border-primary)] border-primary bg-transparent px-[26px] py-[14px] font-sans text-[14px] font-bold uppercase leading-none tracking-[0.12em] text-ink transition-colors duration-150 hover:bg-primary/5 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--ring-focus)] peer-disabled:cursor-not-allowed peer-disabled:opacity-60';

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

export function VendorMarketingUploadField({
  submissionId,
  resumeToken,
  assetSlot,
  label,
  onUploaded,
}: VendorMarketingUploadFieldProps) {
  const [status, setStatus] = useState<UploadStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const id = `vendor-marketing-upload-${assetSlot}`;
  const labelId = `${id}-label`;

  // The thumbnail's object URL is revoked when it is replaced and when the field unmounts.
  useEffect(() => {
    return () => {
      if (previewUrl) window.URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!ALLOWED_MIME_TYPES.includes(file.type)) {
      setStatus('error');
      setErrorMessage('Please choose a JPEG, PNG, or WEBP image.');
      return;
    }

    setStatus('uploading');
    setErrorMessage(null);

    try {
      const fileBase64 = await readFileAsBase64(file);
      const res = await fetch(`/api/vendors/${submissionId}/marketing-asset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assetSlot,
          fileName: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          fileBase64,
          resumeToken,
        }),
      });
      if (res.ok) {
        setFileName(file.name);
        setPreviewUrl(typeof window.URL.createObjectURL === 'function' ? window.URL.createObjectURL(file) : null);
        setStatus('success');
        onUploaded?.();
      } else {
        setStatus('error');
        setErrorMessage('Upload failed. Please try again.');
      }
    } catch {
      setStatus('error');
      setErrorMessage('Upload failed. Please check your connection and try again.');
    }
  }

  const uploaded = status === 'success' || fileName !== null;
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
          <p className="flex min-w-0 max-w-full items-center gap-2 font-sans text-[13px] text-ink">
            <CircleCheck aria-hidden="true" className="size-4 shrink-0" />
            <span className="truncate" title={fileName}>
              {fileName}
            </span>
            <span className="shrink-0 font-semibold">Uploaded</span>
          </p>
        ) : null}
        <input
          id={id}
          type="file"
          accept={ALLOWED_MIME_TYPES.join(',')}
          onChange={handleFileChange}
          disabled={status === 'uploading'}
          className="peer sr-only"
        />
        <label htmlFor={id} className={TRIGGER_CLASS}>
          {uploaded ? 'Replace' : 'Choose image'}
        </label>
        <p className="font-sans text-[13px] text-muted">
          JPEG, PNG or WEBP, up to {MAX_MB} MB
        </p>
      </div>
      <p role="status" aria-live="polite" data-upload-status className="font-sans text-[13px] text-ink">
        {statusText}
      </p>
      {status === 'error' && errorMessage ? (
        <p role="alert" className="flex items-start gap-2 font-sans text-[13px] text-[var(--status-error)]">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{errorMessage}</span>
        </p>
      ) : null}
    </div>
  );
}
