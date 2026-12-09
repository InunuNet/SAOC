'use client';

import { useEffect, useRef, useState } from 'react';

import { formatAdminDate, formatAdminDateTime } from '@/lib/admin-format';
import { NOT_PAID_STATE } from '@/lib/admin-ticket-status';
import { formatDietary } from '@/lib/registration';
import { DetailDrawer, DetailSection } from './DetailDrawer';
import { StatusPill } from './StatusPill';
import { AdminTable } from './table/AdminTable';
import { TICKET_COLUMNS } from './table/columns';
import { TableToolbar, type FilterOption } from './table/TableToolbar';
import { TicketResendControl, type ReceiptStatus, type ResendPreview } from './TicketResendControl';
import { TicketVoidControl, VOIDED_LABEL } from './TicketVoidControl';

/** Serialisable view of a ticket: Firestore Timestamps never cross into this client module. */
export interface TicketRow {
  id: string;
  bookingRef: string;
  attendeeName: string;
  attendeeEmail: string;
  ticketType: string;
  status: string;
  /** Status as shown to admin: a dead reservation is 'not-paid' (lib/admin-ticket-status.ts). */
  displayState: string;
  displayLabel: string;
  /** Why a hold is dead (e.g. "Cancelled at Ozow"), or null. */
  displayReason: string | null;
  purchasedAt: string | null;
  /** When the ticket was voided for the door (POST /api/admin/tickets/void); null when it is not. */
  voidedAt?: string | null;
  /** Dietary and contact details from the registration form; null for every other ticket. */
  registration?: TicketRegistrationView | null;
  /** The order's `paymentModeMismatch` as mode/provider/IsTest, or null (split F4). */
  paymentModeMismatch?: string | null;
  /** The order's `receiptEmail.status` (written by lib/receipt-record.ts), or null when none is recorded. */
  receiptStatus?: ReceiptStatus;
  /** The buyer address, confirmed-ticket count and fingerprint the resend confirm step shows; null when it cannot resend. */
  resendPreview?: ResendPreview | null;
}

/** Serialisable view of a ticket's registration map. Shown in this drawer and the CSV only. */
export interface TicketRegistrationView {
  attendeeNumber: number | null;
  mobile: string;
  societies: string[] | null;
  attending: string;
  judgeAccredited: string;
  judgeOrganisation: string;
  judgeAvailable: string;
  judgeDate: string;
  judgeCommunication: string;
  judgeForum: string;
  dietary: string;
  dietaryOther: string | null;
}

const ALL_STATUSES = 'all';
const STATUS_OPTIONS: readonly FilterOption[] = [
  { value: ALL_STATUSES, label: 'All' },
  { value: 'paid', label: 'Paid' },
  { value: 'checked-in', label: 'Checked in' },
  { value: 'reserved', label: 'Reserved' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: NOT_PAID_STATE, label: 'Not paid' },
];

const EMPTY_TEXT = 'No tickets have been sold yet.';

// WORDING GAP (spec offline-door-checkin B9 G11): no approved word for a voided ticket's state.
// Single plain word in the spec's own term; the pill uses the existing muted "cancelled" style.
// Same list as lib/ticket-void.ts VOIDABLE_STATUSES (server-only module); the route decides.
const VOIDABLE_STATUSES: ReadonlySet<string> = new Set(['paid', 'checked-in', 'refunded', 'cancelled']);

function TicketStatusPill({ row }: { row: TicketRow }) {
  if (row.voidedAt) return <StatusPill status={row.status} tone="cancelled" label={VOIDED_LABEL} />;
  // A dead hold reuses the muted existing "cancelled" pill style; no new colours.
  if (row.displayState === NOT_PAID_STATE) {
    return <StatusPill status={row.status} tone="cancelled" label={row.displayLabel} />;
  }
  return <StatusPill status={row.status} />;
}

function matchesSearch(row: TicketRow, needle: string): boolean {
  return [row.bookingRef, row.attendeeName, row.attendeeEmail, row.ticketType].some((value) =>
    value.toLowerCase().includes(needle),
  );
}

interface TicketsTableProps {
  tickets: TicketRow[];
  /** Decided on the server from the admin's `issue-refund` capability; the void route enforces it again. */
  canVoid?: boolean;
  /** Decided on the server from the admin's `resend-ticket-email` capability; the resend route enforces it again. */
  canResend?: boolean;
}

// Same list as lib/ticket-resend.ts CONFIRMED_TICKET_STATUSES (server-only module); the route decides.
const RESENDABLE_STATUSES: ReadonlySet<string> = new Set(['paid', 'checked-in']);

export function TicketsTable({ tickets, canVoid = false, canResend = false }: TicketsTableProps) {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(ALL_STATUSES);
  const [openId, setOpenId] = useState<string | null>(null);
  // The row voided from this drawer: its void control stays mounted through the refresh that sets
  // voidedAt, so the success status keeps keyboard focus. Cleared on close and on opening a row.
  const [voidedHereId, setVoidedHereId] = useState<string | null>(null);
  // Bumped whenever the drawer closes or shows another row: a void started in an earlier session
  // must not mark the row voided-here when its request finishes (it would remount as active).
  const drawerSession = useRef(0);

  const needle = search.trim().toLowerCase();
  const visible = tickets.filter(
    (row) => (status === ALL_STATUSES || row.displayState === status) && (!needle || matchesSearch(row, needle)),
  );

  function renderCell(columnId: string, row: TicketRow): React.ReactNode {
    switch (columnId) {
      case 'bookingRef':
        return <span className="font-mono text-[13px]">{row.bookingRef}</span>;
      case 'name':
        return row.attendeeName;
      case 'email':
        return row.attendeeEmail;
      case 'ticketType':
        return row.ticketType;
      case 'purchased':
        return formatAdminDate(row.purchasedAt);
      case 'status':
        return <TicketStatusPill row={row} />;
      default:
        return null;
    }
  }

  function cellTitle(columnId: string, row: TicketRow): string | undefined {
    switch (columnId) {
      case 'bookingRef':
        return row.bookingRef;
      case 'name':
        return row.attendeeName;
      case 'email':
        return row.attendeeEmail;
      case 'ticketType':
        return row.ticketType;
      case 'purchased':
        return formatAdminDateTime(row.purchasedAt);
      default:
        return undefined;
    }
  }

  const opened = openId ? (tickets.find((row) => row.id === openId) ?? null) : null;

  // A ticket voided elsewhere: after the refresh the footer (and the control holding focus) is
  // gone, so focus goes to the drawer itself instead of dropping to <body>.
  const openedVoidedElsewhere = opened !== null && Boolean(opened.voidedAt) && opened.id !== voidedHereId;
  useEffect(() => {
    if (!openedVoidedElsewhere) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>('[role="dialog"]')?.focus();
  }, [openedVoidedElsewhere, openId]);

  function drawerFooter(row: TicketRow | null): React.ReactNode {
    if (!row) return undefined;
    const showVoid =
      canVoid && VOIDABLE_STATUSES.has(row.status) && (!row.voidedAt || row.id === voidedHereId);
    const session = drawerSession.current;
    const preview = row.resendPreview ?? null;
    const showResend = canResend && preview !== null && !row.voidedAt && RESENDABLE_STATUSES.has(row.status);
    if (!showVoid && !showResend) return undefined;
    return (
      <div className="flex flex-col items-start gap-3">
        {showResend ? (
          <TicketResendControl
            key={`resend-${row.id}`}
            bookingRef={row.bookingRef}
            receiptStatus={row.receiptStatus ?? null}
            preview={preview}
          />
        ) : null}
        {showVoid ? (
          <TicketVoidControl
            key={row.id}
            bookingRef={row.bookingRef}
            onVoided={() => {
              if (session === drawerSession.current) setVoidedHereId(row.id);
            }}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div>
      <TableToolbar
        searchLabel="Search tickets"
        search={search}
        onSearchChange={setSearch}
        filterLabel="Ticket status"
        filterOptions={STATUS_OPTIONS}
        filterValue={status}
        onFilterChange={setStatus}
        countText={`${visible.length} ${visible.length === 1 ? 'ticket' : 'tickets'}`}
        csvHref="/api/admin/export-csv"
      />
      <AdminTable
        caption="Ticket sales and check-in status"
        columns={TICKET_COLUMNS}
        rows={visible}
        getRowId={(row) => row.id}
        renderCell={renderCell}
        cellTitle={cellTitle}
        onOpen={(row) => {
          if (row.id !== openId) drawerSession.current += 1;
          setVoidedHereId(null);
          setOpenId(row.id);
        }}
        selectedId={opened?.id ?? null}
        sortedDescColumnId="purchased"
        emptyText={EMPTY_TEXT}
        card={(row) => ({
          title: row.attendeeName,
          status: <TicketStatusPill row={row} />,
          fields: [
            { label: 'Booking ref', value: row.bookingRef },
            { label: 'Ticket type', value: row.ticketType },
            { label: 'Purchased', value: formatAdminDate(row.purchasedAt) },
          ],
        })}
      />
      <DetailDrawer
        open={opened !== null}
        title={opened?.attendeeName ?? ''}
        subtitle={opened?.attendeeEmail}
        onClose={() => {
          drawerSession.current += 1;
          setVoidedHereId(null);
          setOpenId(null);
        }}
        rowId={opened?.id}
        footer={drawerFooter(opened)}
      >
        {opened ? <TicketDetail row={opened} /> : null}
      </DetailDrawer>
    </div>
  );
}

const NOT_PROVIDED = 'Not provided';

function TicketDetail({ row }: { row: TicketRow }) {
  const { registration } = row;
  return (
    <>
      <DetailSection
        title="Ticket"
        items={[
          { label: 'Booking ref', value: row.bookingRef },
          { label: 'Ticket type', value: row.ticketType },
          { label: 'Status', value: <TicketStatusPill row={row} /> },
          ...(row.displayReason ? [{ label: 'Reason', value: row.displayReason }] : []),
          { label: 'Purchased', value: formatAdminDateTime(row.purchasedAt) },
          // WORDING GAP (split F4): the raw field name is the label; no admin wording exists yet.
          ...(row.paymentModeMismatch
            ? [{ label: 'paymentModeMismatch', value: row.paymentModeMismatch }]
            : []),
          ...(row.voidedAt ? [{ label: VOIDED_LABEL, value: formatAdminDateTime(row.voidedAt) }] : []),
        ]}
      />
      {registration ? (
        <DetailSection
          title="Registration"
          items={[
            { label: 'Attendee number', value: String(registration.attendeeNumber ?? NOT_PROVIDED) },
            { label: 'Attending', value: registration.attending || NOT_PROVIDED },
            { label: 'Dietary', value: formatDietary(registration) || NOT_PROVIDED },
            { label: 'Mobile', value: registration.mobile || NOT_PROVIDED },
            { label: 'Societies', value: registration.societies?.join('; ') || NOT_PROVIDED },
            { label: 'Accredited judge', value: registration.judgeAccredited || NOT_PROVIDED },
            { label: 'Judging organisation', value: registration.judgeOrganisation || NOT_PROVIDED },
            { label: 'Available as show judge', value: registration.judgeAvailable || NOT_PROVIDED },
            { label: 'Date available', value: registration.judgeDate || NOT_PROVIDED },
            { label: 'Judges Communication', value: registration.judgeCommunication || NOT_PROVIDED },
            { label: 'Judges Forum', value: registration.judgeForum || NOT_PROVIDED },
          ]}
        />
      ) : null}
    </>
  );
}
