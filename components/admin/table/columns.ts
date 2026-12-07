// Column configs for the three admin tables (goldens/table-columns.md). Priority 1 always
// shows, 2 shows from 640, 3 shows only from 1024. Widths are percentages of the fixed-layout
// table and each set sums to 100.

export type ColumnAlign = 'left' | 'right';
export type ColumnPriority = 1 | 2 | 3;

export interface ColumnDef {
  id: string;
  label: string;
  width: string;
  priority: ColumnPriority;
  align: ColumnAlign;
  /** Wrap to two lines instead of truncating to one. */
  wrap?: boolean;
}

export const TICKET_COLUMNS: readonly ColumnDef[] = [
  { id: 'bookingRef', label: 'Booking ref', width: '17%', priority: 1, align: 'left' },
  { id: 'name', label: 'Name', width: '19%', priority: 1, align: 'left' },
  { id: 'email', label: 'Email', width: '22%', priority: 3, align: 'left' },
  { id: 'ticketType', label: 'Ticket type', width: '15%', priority: 2, align: 'left', wrap: true },
  { id: 'purchased', label: 'Purchased', width: '13%', priority: 2, align: 'right' },
  { id: 'status', label: 'Status', width: '14%', priority: 1, align: 'left' },
];

export const APPLICATION_COLUMNS: readonly ColumnDef[] = [
  { id: 'business', label: 'Business', width: '32%', priority: 1, align: 'left' },
  { id: 'category', label: 'Category', width: '20%', priority: 3, align: 'left' },
  { id: 'stands', label: 'Stand', width: '10%', priority: 2, align: 'right' },
  { id: 'submitted', label: 'Submitted', width: '14%', priority: 2, align: 'right' },
  { id: 'status', label: 'Status', width: '14%', priority: 1, align: 'left' },
  { id: 'view', label: 'View', width: '10%', priority: 1, align: 'right' },
];

// Plant entry register (spec F5). Labels are Lee-Ann's field labels; the email, cell number and
// grower identifier are in the download only. Accepted terms and Date submitted are Brad's
// headings (4 Dec 2026).
export const PLANT_ENTRY_COLUMNS: readonly ColumnDef[] = [
  { id: 'surname', label: 'Surname', width: '10%', priority: 1, align: 'left' },
  { id: 'name', label: 'Name', width: '8%', priority: 1, align: 'left' },
  { id: 'societyName', label: 'Society Name', width: '12%', priority: 3, align: 'left' },
  { id: 'plantName', label: 'Plant Name', width: '14%', priority: 1, align: 'left' },
  { id: 'classNumber', label: 'Class Number', width: '7%', priority: 2, align: 'left' },
  { id: 'nationalShowJudging', label: 'National Show Judging', width: '9%', priority: 2, align: 'left' },
  { id: 'saocJudging', label: 'SAOC Judging', width: '8%', priority: 2, align: 'left' },
  { id: 'plantId', label: 'Plant Identifier number', width: '12%', priority: 1, align: 'left' },
  { id: 'acceptedTerms', label: 'Accepted terms', width: '8%', priority: 3, align: 'left' },
  { id: 'dateSubmitted', label: 'Date submitted', width: '12%', priority: 2, align: 'left' },
];

export const VENDOR_COLUMNS: readonly ColumnDef[] = [
  { id: 'business', label: 'Business', width: '30%', priority: 1, align: 'left' },
  { id: 'category', label: 'Category', width: '18%', priority: 3, align: 'left' },
  { id: 'submitted', label: 'Submitted', width: '14%', priority: 2, align: 'right' },
  { id: 'status', label: 'Status', width: '14%', priority: 1, align: 'left' },
  { id: 'standPayment', label: 'Stand payment', width: '16%', priority: 2, align: 'left' },
  { id: 'view', label: 'View', width: '8%', priority: 1, align: 'right' },
];
