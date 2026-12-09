'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';

import type { VendorSubmission, VendorSubmissionStatus, VendorStandOrderStatus } from '@/types/index';
import type { VendorReviewAction } from '@/lib/vendor-review';
import { isVendorListingCandidate } from '@/lib/vendor-listing';
import { LISTING_STATUS_TEXT, listingStatusLines, withListingAudit } from '@/lib/vendor-listing-status';
import { formatAdminDate, formatAdminDateTime } from '@/lib/admin-format';
import { readAdminResponseBody } from '@/lib/admin-response-body';
import { vendorCategoryLabels } from '@/lib/vendor-category-labels';
import { MAX_PRODUCT_PHOTO_COUNT, countProductPhotoPaths } from '@/lib/vendor-product-photos';
import { decidePhotoLink } from '@/lib/vendor-photo-link-eligibility';
import { STAND_PAYMENT_LABELS } from '@/lib/vendor-stand-payment-labels';
import { PAID_SIZE_MISMATCH_MARKER, PAID_SIZE_MISMATCH_TITLE } from '@/lib/vendor-stand-paid-size';
import { DetailDrawer, DetailSection } from './DetailDrawer';
import { StatusPill } from './StatusPill';
import { AdminTable } from './table/AdminTable';
import { VENDOR_COLUMNS } from './table/columns';
import { TableToolbar, type FilterOption } from './table/TableToolbar';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, FOCUS_RING } from './tokens';
import { useDrawerParam } from './useDrawerParam';
import { VendorPaymentLinkControl } from './VendorPaymentLinkControl';
import {
  AUTO_APPROVED_LABEL,
  PAYMENT_LINK_EMAIL_NOT_SENT_LABEL,
  isAutoApproved,
  paymentLinkEmailNotSent,
  withPaymentLinkEmailCleared,
} from '@/lib/vendor-auto-approval';
import { VendorPaymentLinkRevokeControl } from './VendorPaymentLinkRevokeControl';
import { VendorPhotoLinkControl } from './VendorPhotoLinkControl';

// Stand-payment pill tones reuse StatusPill's existing styles: in-flight reads as "in progress",
// paid as "settled", anything else as neutral.
const STAND_PAYMENT_TONES: Record<VendorStandOrderStatus | 'not-started', string> = {
  'not-started': 'neutral',
  pending: 'under-review',
  paid: 'approved',
  failed: 'neutral',
  cancelled: 'neutral',
};

type StatusFilter = 'all' | VendorSubmissionStatus;

const STATUS_OPTIONS: readonly FilterOption[] = [
  { value: 'all', label: 'All' },
  { value: 'submitted', label: 'Submitted' },
  { value: 'under-review', label: 'Under review' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
];

const EMPTY_TEXT = 'No vendor applications have been submitted yet.';
const NOT_PROVIDED = '—';

function matchesSearch(row: VendorSubmission, needle: string): boolean {
  return [row.businessName, row.contactPersonName, row.contactEmail, row.vendorCategory.join(' ')].some(
    (value) => value.toLowerCase().includes(needle),
  );
}

// Which review action(s) are offered for a given current status. A submission at
// 'approved'/'rejected' offers none — it is a terminal state in
// lib/vendor-review.ts's closed transition machine.
const AVAILABLE_ACTIONS: Record<string, VendorReviewAction[]> = {
  submitted: ['start-review'],
  'under-review': ['approve', 'reject'],
};

const ACTION_LABELS: Record<VendorReviewAction, string> = {
  'start-review': 'Start review',
  approve: 'Approve',
  reject: 'Reject',
};

const LISTING_CONSENT_CONFIRM = "This vendor hasn't given permission to be listed. Publish anyway?";

interface VendorReviewTableProps {
  submissions: VendorSubmission[];
  /** F32 — keyed by vendorSubmissionId; a submission absent from this map is "not started". */
  standPaymentStatusById?: Record<string, VendorStandOrderStatus>;
  /** Submission ids whose paid booth size differs from the registered size. */
  sizeMismatchById?: Record<string, boolean>;
}

// Product photos are optional, like the logo (Brad, 4 Dec 2026): the committee sees how many of
// the up-to-3 photos were uploaded, but a short count never blocks or flags a submission. The
// logo is not part of this count.
function countUploadedProductPhotos(row: VendorSubmission): number {
  return countProductPhotoPaths([row.productPhoto1Path, row.productPhoto2Path, row.productPhoto3Path]);
}

export function VendorReviewTable({
  submissions,
  standPaymentStatusById = {},
  sizeMismatchById = {},
}: VendorReviewTableProps) {
  const [rows, setRows] = useState(submissions);
  // Per vendor, never table-wide (QA r3): one vendor's action finishing must not re-enable
  // another vendor's controls while that vendor's own request is still in flight.
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  // Hotfix (contracts/golden/vendor-stand-payment-link-visibility) -- fetched links, keyed by
  // vendorSubmissionId, so the manual-copy fallback stays visible after a successful fetch.
  const [paymentUrlById, setPaymentUrlById] = useState<Record<string, string>>({});
  // Photo-resume links (vendor-flow-fixes F2), keyed by vendorSubmissionId, same fallback role.
  const [photoUrlById, setPhotoUrlById] = useState<Record<string, string>>({});
  // SEC-22: how many links each row has minted here. Part of the revoke control's key, so a new
  // link remounts it: a stale "Payment link disabled." never sits beside a live link.
  const [linkMintsById, setLinkMintsById] = useState<Record<string, number>>({});
  // SEC-22: "Get new payment link" and "Disable link" for one vendor never run at once, so a late
  // response can never overwrite the newer state. The ref is the guard (checked synchronously);
  // linkBusyIds mirrors it so the same per-vendor record also disables that vendor's controls.
  const linkActionInFlight = useRef(new Set<string>());
  const [linkBusyIds, setLinkBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  function claimLinkAction(id: string): boolean {
    if (linkActionInFlight.current.has(id)) return false;
    linkActionInFlight.current.add(id);
    setLinkBusyIds(new Set(linkActionInFlight.current));
    return true;
  }

  function releaseLinkAction(id: string): void {
    linkActionInFlight.current.delete(id);
    setLinkBusyIds(new Set(linkActionInFlight.current));
  }

  function markPending(id: string): void {
    setPendingIds((current) => new Set(current).add(id));
  }

  function clearPending(id: string): void {
    setPendingIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }
  // F30 -- per-row result of the last Publish to listing click ('Published' / 'Already listed').
  const [listingStateById, setListingStateById] = useState<Record<string, string>>({});

  // A failed action sets `error`; scroll its banner into view so a failure is never silent
  // when the row that was clicked sits far below it.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  // Hotfix (contracts/golden/vendor-stand-payment-link-visibility, 2026-09-01) -- shares the
  // error banner with handleAction above; its busy state is the per-vendor link guard. The
  // route ALWAYS mints a fresh token per call ("reissue, not unlock"), so re-clicking after a
  // successful fetch is expected and re-copies a new, still-valid link.
  async function handleResendPaymentLink(id: string) {
    if (!claimLinkAction(id)) return;
    setError(null);

    try {
      const res = await fetch(`/api/admin/vendors/${id}/resend-payment-link`, { method: 'POST' });
      const body = await readAdminResponseBody<{ success?: boolean; paymentUrl?: string; error?: string }>(res);

      if (!res.ok || !body.success || !body.paymentUrl) {
        setError(body.error ?? 'Failed to generate the payment link.');
        return;
      }

      const paymentUrl = body.paymentUrl;
      setPaymentUrlById((current) => ({ ...current, [id]: paymentUrl }));
      setLinkMintsById((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
      // The route clears standPaymentLinkEmailFailedAt on success; mirror it so the label goes.
      setRows((current) => current.map((row) => withPaymentLinkEmailCleared(row, id)));

      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(paymentUrl);
        } catch {
          // Clipboard write blocked (permissions, insecure context, etc.) -- the URL stays
          // visible inline as a manual-copy fallback, so this is not an error state.
        }
      }
    } catch {
      setError('Failed to reach the server. Please try again.');
    } finally {
      releaseLinkAction(id);
    }
  }

  // SEC-22: copies the link already shown; minting again would disable the one just handed out.
  async function handleCopyPaymentLink(id: string) {
    const paymentUrl = paymentUrlById[id];
    if (!paymentUrl || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(paymentUrl);
    } catch {
      // Clipboard blocked -- the URL stays visible inline as a manual-copy fallback.
    }
  }

  // SEC-22 (D4): disables every payment link for the vendor; the row stops showing the old one.
  // Resolves null, not false, when another link action for this vendor is still in flight: nothing
  // was sent, so the control shows no failure.
  async function handleRevokePaymentLink(id: string): Promise<boolean | null> {
    if (!claimLinkAction(id)) return null;
    try {
      const res = await fetch(`/api/admin/vendors/${id}/revoke-payment-link`, { method: 'POST' });
      if (!res.ok) return false;
    } catch {
      return false;
    } finally {
      releaseLinkAction(id);
    }
    setPaymentUrlById((current) => {
      const { [id]: _shown, ...rest } = current;
      void _shown;
      return rest;
    });
    return true;
  }

  // Same per-vendor pending and error state, and copy-with-visible-fallback, as the payment link.
  // The route ALWAYS mints a fresh link and sends no email.
  async function handleGetPhotoLink(id: string) {
    markPending(id);
    setError(null);

    try {
      const res = await fetch(`/api/admin/vendors/${id}/resend-photo-link`, { method: 'POST' });
      const body = await readAdminResponseBody<{ success?: boolean; photoUrl?: string; error?: string }>(res);

      if (!res.ok || !body.success || !body.photoUrl) {
        setError(body.error ?? 'Failed to generate the photo upload link.');
        return;
      }

      const photoUrl = body.photoUrl;
      setPhotoUrlById((current) => ({ ...current, [id]: photoUrl }));

      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(photoUrl);
        } catch {
          // Clipboard write blocked -- the URL stays visible inline as a manual-copy fallback.
        }
      }
    } catch {
      setError('Failed to reach the server. Please try again.');
    } finally {
      clearPending(id);
    }
  }

  // F30 -- publishes the allowlisted projection to the public listing. A 'consent-missing'
  // refusal asks for explicit confirmation and retries once with acknowledgeNoConsent.
  async function handlePublishListing(
    id: string,
    acknowledgeNoConsent = false,
    mode: 'publish' | 'refresh' = 'publish',
  ) {
    markPending(id);
    setError(null);

    try {
      const res = await fetch(`/api/admin/vendors/${id}/publish-listing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ acknowledgeNoConsent, mode }),
      });
      const body = await readAdminResponseBody<{
        success?: boolean;
        outcome?: 'created' | 'already-listed' | 'refreshed';
        reason?: string;
        error?: string;
        warnings?: string[];
        listing?: unknown;
      }>(res);

      if (res.status === 409 && body.reason === 'consent-missing' && !acknowledgeNoConsent) {
        if (window.confirm(LISTING_CONSENT_CONFIRM)) {
          await handlePublishListing(id, true, mode);
        }
        return;
      }

      if (!res.ok || !body.success) {
        setError(body.error ?? 'Publish failed');
        return;
      }

      const outcome =
        body.outcome === 'refreshed'
          ? 'Refreshed'
          : body.outcome === 'already-listed'
            ? 'Already listed'
            : 'Published';
      setListingStateById((current) => ({ ...current, [id]: outcome }));
      // The drawer's status lines are derived from the row: take the audit the route just wrote.
      const listing = body.listing;
      setRows((current) => current.map((row) => (row.id === id ? withListingAudit(row, listing) : row)));
      const warning = body.warnings?.find(
        (code): code is keyof typeof LISTING_STATUS_TEXT => code in LISTING_STATUS_TEXT,
      );
      if (warning) setError(LISTING_STATUS_TEXT[warning]);
    } catch {
      setError('Publish failed');
    } finally {
      clearPending(id);
    }
  }

  async function handleAction(id: string, action: VendorReviewAction) {
    markPending(id);
    setError(null);

    try {
      const res = await fetch(`/api/admin/vendors/${id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });

      // A non-JSON body (e.g. a plain-text 401 from the beta wall) must fall through to the
      // !res.ok branch below rather than throw into the "reach the server" catch.
      const parsed: unknown = await res.json().catch(() => null);
      // A JSON `null` (or any non-object) counts as no body.
      const body = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as {
        success?: boolean;
        status?: string;
        emailError?: string;
        error?: string;
      };

      if (!res.ok || !body.success || !body.status) {
        setError(body.error ?? 'Failed to update vendor submission.');
        return;
      }

      const nextStatus = body.status as VendorSubmissionStatus;
      setRows((current) =>
        current.map((row) => (row.id === id ? { ...row, status: nextStatus } : row)),
      );
      // The decision is saved at this point; surface a failed vendor email in the same banner.
      if (body.emailError) setError(body.emailError);
    } catch {
      setError('Failed to reach the server. Please try again.');
    } finally {
      clearPending(id);
    }
  }

  const { viewId, open, close } = useDrawerParam();
  const [status, setStatus] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');

  const needle = search.trim().toLowerCase();
  const visible = rows.filter(
    (row) => (status === 'all' || row.status === status) && (!needle || matchesSearch(row, needle)),
  );
  const selected = viewId ? (rows.find((row) => row.id === viewId) ?? null) : null;

  const errorBanner = error ? (
    <p
      ref={errorRef}
      className="mb-4 flex items-start gap-2 rounded-sm border-2 border-[var(--status-error)] px-4 py-3 font-sans text-[14px] font-medium text-[var(--status-error)]"
      role="alert"
    >
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>{error}</span>
    </p>
  ) : null;

  function standPaymentOf(id: string): VendorStandOrderStatus | 'not-started' {
    return standPaymentStatusById[id] ?? 'not-started';
  }

  function sizeMismatchMarker(): React.ReactNode {
    return (
      <span title={PAID_SIZE_MISMATCH_TITLE} className="text-[12px] font-medium text-[var(--status-warning)]">
        {PAID_SIZE_MISMATCH_MARKER}
      </span>
    );
  }

  function renderCell(columnId: string, row: VendorSubmission): React.ReactNode {
    switch (columnId) {
      case 'business':
        return (
          <>
            <span className="block truncate font-medium">{row.businessName}</span>
            <span className="block truncate text-[13px] text-muted">
              {row.contactPersonName} · {row.contactEmail}
            </span>
          </>
        );
      case 'category':
        return vendorCategoryLabels(row.vendorCategory);
      case 'submitted':
        return formatAdminDate(row.submittedAt);
      case 'status':
        return (
          <span className="inline-flex max-w-full flex-wrap items-center gap-2">
            <StatusPill status={row.status} />
            {isAutoApproved(row) && (
              <span className="text-[12px] text-muted">{AUTO_APPROVED_LABEL}</span>
            )}
          </span>
        );
      case 'standPayment': {
        const payment = standPaymentOf(row.id);
        return (
          <span className="inline-flex max-w-full items-center gap-2">
            <StatusPill status={payment} label={STAND_PAYMENT_LABELS[payment]} tone={STAND_PAYMENT_TONES[payment]} />
            {sizeMismatchById[row.id] ? sizeMismatchMarker() : null}
          </span>
        );
      }
      case 'view':
        return (
          <button
            type="button"
            data-row-view={row.id}
            onClick={() => open(row.id)}
            aria-label={`View ${row.businessName}`}
            className={`min-h-[44px] px-2 font-sans text-[14px] font-semibold text-primary underline decoration-accent underline-offset-4 hover:text-primary-800 ${FOCUS_RING}`}
          >
            View
          </button>
        );
      default:
        return null;
    }
  }

  function cellTitle(columnId: string, row: VendorSubmission): string | undefined {
    switch (columnId) {
      case 'business':
        return `${row.businessName} — ${row.contactPersonName}, ${row.contactEmail}`;
      case 'category':
        return vendorCategoryLabels(row.vendorCategory);
      case 'submitted':
        return formatAdminDateTime(row.submittedAt);
      default:
        return undefined;
    }
  }

  function renderFooter(row: VendorSubmission): React.ReactNode {
    const actions = AVAILABLE_ACTIONS[row.status] ?? [];
    const standPaymentStatus = standPaymentOf(row.id);
    const uploadedProductPhotoCount = countUploadedProductPhotos(row);
    const showPhotoLink = decidePhotoLink({
      status: row.status,
      approvalSource: row.approvalSource,
      uploadedProductPhotoCount,
    }).ok;
    const listingState = listingStateById[row.id] ?? (row.listingDocumentId ? 'Published' : null);
    const showListingControls = isVendorListingCandidate(row);
    const listingLines = listingStatusLines(row);
    // The same per-vendor records the guards use: this row's own actions only.
    const busy = pendingIds.has(row.id) || linkBusyIds.has(row.id);

    return (
      <div>
        {errorBanner}
        <div className="flex flex-wrap items-start gap-3">
          <Link href={`/admin/vendors/${row.id}`} className={BUTTON_SECONDARY}>
            View full registration
          </Link>
          {actions.map((action) => (
            <button
              key={action}
              type="button"
              disabled={busy}
              onClick={() => handleAction(row.id, action)}
              className={action === 'reject' ? BUTTON_SECONDARY : BUTTON_PRIMARY}
            >
              {busy ? 'Saving…' : ACTION_LABELS[action]}
            </button>
          ))}
          {row.status === 'approved' && standPaymentStatus !== 'paid' && (
            <VendorPaymentLinkControl
              isPending={busy}
              paymentUrl={paymentUrlById[row.id] ?? null}
              onRequestLink={() => handleResendPaymentLink(row.id)}
              onCopyLink={() => handleCopyPaymentLink(row.id)}
            />
          )}
          {paymentLinkEmailNotSent(row) && standPaymentStatus !== 'paid' && (
            <span
              data-payment-link-email-not-sent=""
              className="self-center text-[13px] font-medium text-[var(--status-warning)]"
            >
              {PAYMENT_LINK_EMAIL_NOT_SENT_LABEL}
            </span>
          )}
          {row.status === 'approved' && standPaymentStatus !== 'paid' && (
            <VendorPaymentLinkRevokeControl
              key={`${row.id}:${linkMintsById[row.id] ?? 0}`}
              disabled={busy}
              onRevoke={() => handleRevokePaymentLink(row.id)}
            />
          )}
          {showListingControls &&
            (listingState ? (
              <>
                <span className="text-muted">{listingState}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handlePublishListing(row.id, false, 'refresh')}
                  className={BUTTON_SECONDARY}
                >
                  {busy ? 'Saving…' : 'Refresh listing'}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => handlePublishListing(row.id)}
                className={BUTTON_SECONDARY}
              >
                {busy ? 'Saving…' : 'Publish to listing'}
              </button>
            ))}
          {showPhotoLink && (
            <VendorPhotoLinkControl
              isPending={busy}
              photoUrl={photoUrlById[row.id] ?? null}
              onRequestLink={() => handleGetPhotoLink(row.id)}
            />
          )}
        </div>
        <ul className="mt-3 space-y-1 font-sans text-[13px]" data-listing-status="">
          {listingLines.map((line) => (
            <li
              key={line.code}
              className={line.warning ? 'text-[var(--status-warning)]' : 'text-muted'}
            >
              {line.text}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  function renderDetail(row: VendorSubmission): React.ReactNode {
    const payment = standPaymentOf(row.id);
    const photoCount = countUploadedProductPhotos(row);

    return (
      <>
        <DetailSection
          title="Business"
          items={[
            { label: 'Business name', value: row.businessName },
            { label: 'Trading name', value: row.tradingName || NOT_PROVIDED },
            { label: 'Category', value: vendorCategoryLabels(row.vendorCategory) },
            { label: 'Status', value: <StatusPill status={row.status} /> },
            ...(isAutoApproved(row) ? [{ label: 'Approval', value: AUTO_APPROVED_LABEL }] : []),
            { label: 'Submitted', value: formatAdminDateTime(row.submittedAt) },
          ]}
        />
        <DetailSection
          title="Contact"
          items={[
            { label: 'Contact person', value: row.contactPersonName },
            { label: 'Email', value: row.contactEmail },
            { label: 'Cell phone', value: row.contactCellPhone },
            { label: 'Emergency contact', value: row.emergencyContactName || NOT_PROVIDED },
            { label: 'Emergency phone', value: row.emergencyContactCellPhone || NOT_PROVIDED },
          ]}
        />
        <DetailSection
          title="Stand"
          items={[
            {
              label: 'Stand size',
              value: (
                <span className="inline-flex max-w-full items-center gap-2">
                  {row.boothSize ?? row.boothCount ?? NOT_PROVIDED}
                  {sizeMismatchById[row.id] ? sizeMismatchMarker() : null}
                </span>
              ),
            },
            { label: 'Stand number', value: row.boothNumber || NOT_PROVIDED },
          ]}
        />
        <DetailSection
          title="Permits"
          items={[
            { label: 'Phytosanitary / import permit', value: row.phytosanitaryPermitNumber || NOT_PROVIDED },
            { label: 'CITES permit', value: row.citesPermitNumber || NOT_PROVIDED },
            { label: 'Food-handling certificate', value: row.foodHandlingCertificateNumber || NOT_PROVIDED },
            {
              label: 'Note',
              value: (
                <span className="text-[12px] text-muted">
                  Permit and certificate numbers are recorded as submitted and have not been verified by SAOC.
                </span>
              ),
            },
          ]}
        />
        <DetailSection
          title="Payment"
          items={[
            {
              label: 'Stand payment',
              value: (
                <span className="inline-flex max-w-full items-center gap-2">
                  <StatusPill status={payment} label={STAND_PAYMENT_LABELS[payment]} tone={STAND_PAYMENT_TONES[payment]} />
                  {sizeMismatchById[row.id] ? sizeMismatchMarker() : null}
                </span>
              ),
            },
            { label: 'Office payment', value: row.paymentReceived ? 'Received' : 'Not received' },
          ]}
        />
        <DetailSection
          title="Photos"
          items={[
            {
              label: 'Product photos',
              value: (
                <>
                  {photoCount}/{MAX_PRODUCT_PHOTO_COUNT} photos
                </>
              ),
            },
            { label: 'Logo', value: row.logoPath ? 'Uploaded' : NOT_PROVIDED },
          ]}
        />
      </>
    );
  }

  return (
    <div>
      <TableToolbar
        searchLabel="Search vendors"
        search={search}
        onSearchChange={setSearch}
        filterLabel="Vendor status"
        filterOptions={STATUS_OPTIONS}
        filterValue={status}
        onFilterChange={(value) => setStatus(value as StatusFilter)}
        countText={`${visible.length} ${visible.length === 1 ? 'vendor' : 'vendors'}`}
      />
      {selected ? null : errorBanner}
      <AdminTable
        caption="Vendor application review status"
        columns={VENDOR_COLUMNS}
        rows={visible}
        getRowId={(row) => row.id}
        renderCell={renderCell}
        cellTitle={cellTitle}
        onOpen={(row) => open(row.id)}
        sortedDescColumnId="submitted"
        selectedId={selected?.id ?? null}
        emptyText={EMPTY_TEXT}
        card={(row) => ({
          title: row.businessName,
          status: <StatusPill status={row.status} />,
          fields: [
            { label: 'Contact', value: row.contactPersonName },
            { label: 'Submitted', value: formatAdminDate(row.submittedAt) },
            {
              label: 'Stand payment',
              value: sizeMismatchById[row.id]
                ? `${STAND_PAYMENT_LABELS[standPaymentOf(row.id)]} · ${PAID_SIZE_MISMATCH_MARKER}`
                : STAND_PAYMENT_LABELS[standPaymentOf(row.id)],
            },
          ],
        })}
      />

      <DetailDrawer
        open={selected !== null}
        title={selected?.businessName ?? ''}
        subtitle={selected ? selected.contactEmail : undefined}
        onClose={close}
        rowId={selected?.id}
        footer={selected ? renderFooter(selected) : null}
      >
        {selected ? renderDetail(selected) : null}
      </DetailDrawer>
    </div>
  );
}
