// Admin CSV export of vendor registrations (round 1, F7). The pure builder and the request
// handler; the route (app/api/admin/vendors/export-csv/route.ts) wires the real collaborators.
// Every cell goes through csvField() (formula leaders neutralised, then RFC 4180 quoting).
// This is personal data: no row content, name or email is ever logged.
//
// Relative imports, not '@/': the check scripts load this module outside Next.js alias resolution.
import { formatAdminDateTime } from './admin-format';
import { CSV_BYTE_ORDER_MARK, csvField } from './csv-field';
import { getBoothTypeLabel } from './vendor-booth-type-labels';
import { vendorCategoryLabels } from './vendor-category-labels';
import { VENDOR_EXTRA_ITEM_MAX_COUNT, priceVendorOrder } from './vendor-order-pricing';
import { countProductPhotoPaths } from './vendor-product-photos';
import { VENDOR_SETUP_DAYS, setupSlotLabel } from './vendor-setup-slots';
import { registeredBoothCount } from './vendor-stand-paid-size';
import {
  VENDOR_STAND_BOOTH_SIZES,
  VENDOR_STAND_BOOTH_SIZE_LABELS,
  VENDOR_STAND_PRICE_ZAR_CENTS,
  type VendorStandBoothSizeValue,
} from './vendor-stand-pricing';
import {
  ENTITY_TYPE_LABELS,
  FOOD_CERTIFICATION_LABELS,
  PAYMENT_METHOD_LABELS,
  WASTE_TYPE_LABELS,
  humanise,
} from './vendor-submission-labels';
import { formatVehicleForDisplay, vehiclesForDisplay } from './vendor-vehicles';

export const VENDOR_EXPORT_FILENAME = 'vendor-registrations.csv';

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_SERVER_ERROR = 500;
const CENTS_PER_RAND = 100;
const LIST_SEPARATOR = '; ';
const NO_STORE = 'no-store';
const NOT_STARTED = 'not started';
const YES = 'Yes';
const NO = 'No';

type Doc = Record<string, unknown>;
type TimestampLike = { toMillis(): number };

export interface VendorCsvRow {
  id: string;
  data: Doc;
  standOrder: Doc | null;
}

interface Column {
  header: string;
  value(row: VendorCsvRow): string;
}

// ---------------------------------------------------------------- cell helpers

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function yesNo(value: unknown): string {
  if (value === true) return YES;
  if (value === false) return NO;
  return '';
}

function isTimestampLike(value: unknown): value is TimestampLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toMillis?: unknown }).toMillis === 'function' // duck-typed Firestore Timestamp
  );
}

function dateTime(value: unknown): string {
  if (value instanceof Date) return formatAdminDateTime(value);
  if (isTimestampLike(value)) return formatAdminDateTime(new Date(value.toMillis()));
  if (typeof value === 'string' && value !== '') return formatAdminDateTime(value);
  return '';
}

function labelled(value: unknown, labels: Readonly<Record<string, string>>): string {
  const slug = text(value);
  return slug === '' ? '' : (labels[slug] ?? humanise(slug));
}

function labelledList(
  value: unknown,
  labels: Readonly<Record<string, string>>,
  other?: unknown,
): string {
  if (!Array.isArray(value)) return '';
  const extra = text(other);
  return value
    .map((entry) => {
      const label = labelled(entry, labels);
      return entry === 'other' && extra !== '' ? `${label}: ${extra}` : label;
    })
    .filter((label) => label !== '')
    .join(LIST_SEPARATOR);
}

function tableEntries(value: unknown): Doc[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is Doc => typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  );
}

function spaced(parts: string[]): string {
  return parts.filter((part) => part !== '').join(' ');
}

function equipmentRow(entry: Doc): string {
  const quantity = text(entry.quantity);
  return spaced([
    text(entry.equipment),
    quantity === '' ? '' : `x${quantity}`,
    text(entry.wattage),
    text(entry.runningTimePerDay),
  ]);
}

function gasRow(entry: Doc): string {
  const count = text(entry.cylinderCount);
  const size = spaced([text(entry.cylinderSize), count === '' ? '' : `x${count}`]);
  return [text(entry.equipmentType), text(entry.gasType), size].filter((p) => p !== '').join(', ');
}

function wholeCount(value: unknown): number {
  const ok = typeof value === 'number' && Number.isInteger(value);
  return ok && value >= 0 && value <= VENDOR_EXTRA_ITEM_MAX_COUNT ? value : 0;
}

function rand(cents: number | null): string {
  return cents === null ? '' : (cents / CENTS_PER_RAND).toFixed(2);
}

function businessEntityType(data: Doc): string {
  const label = labelled(data.businessEntityType, ENTITY_TYPE_LABELS);
  const other = text(data.businessEntityTypeOther);
  return data.businessEntityType === 'other' && other !== '' ? `${label}: ${other}` : label;
}

function vendorCategories(data: Doc): string {
  if (!Array.isArray(data.vendorCategory)) return '';
  return data.vendorCategory
    .map(text)
    .filter((slug) => slug !== '')
    .map((slug) => {
      const label = vendorCategoryLabels([slug]);
      return label === slug ? humanise(slug) : label;
    })
    .join(LIST_SEPARATOR);
}

function boothSize(data: Doc): VendorStandBoothSizeValue | null {
  const count = registeredBoothCount(data);
  return VENDOR_STAND_BOOTH_SIZES.find((size) => size === count) ?? null;
}

function marketingPermission(value: unknown): string {
  if (value === 'full') return 'Full permission';
  if (value === 'listing-only') return 'Vendor listing only';
  return '';
}

function setupDayLabel(value: unknown): string {
  const day = text(value);
  return VENDOR_SETUP_DAYS.find((entry) => entry.value === day)?.label ?? day;
}

function setupSlotText(value: unknown): string {
  const slot = text(value);
  return slot === '' ? '' : setupSlotLabel(slot);
}

/** The order at today's stand prices; every amount is empty or the figure the form showed. */
function pricing(data: Doc) {
  const size = boothSize(data);
  const priced = priceVendorOrder({
    standCount: size,
    standUnitAmountCents: size === null ? null : VENDOR_STAND_PRICE_ZAR_CENTS[size],
    tableCount: wholeCount(data.tableCount),
    chairCount: wholeCount(data.chairCount),
  });
  const lineCents = (key: 'stand' | 'tables' | 'chairs'): number | null =>
    priced.lines.find((line) => line.key === key)?.lineAmountCents ?? null;
  return {
    stand: lineCents('stand'),
    tables: lineCents('tables') ?? 0,
    chairs: lineCents('chairs') ?? 0,
    total: size === null ? null : priced.totalCents,
  };
}

function paidOrder(row: VendorCsvRow): Doc | null {
  return row.standOrder !== null && row.standOrder.status === 'paid' ? row.standOrder : null;
}

function amountPaid(row: VendorCsvRow): string {
  const order = paidOrder(row);
  const amount = order?.amount;
  return typeof amount === 'number' && Number.isFinite(amount) ? amount.toFixed(2) : '';
}

function field(header: string, key: string): Column {
  return { header, value: (row) => text(row.data[key]) };
}

function flag(header: string, key: string): Column {
  return { header, value: (row) => yesNo(row.data[key]) };
}

function computed(header: string, value: Column['value']): Column {
  return { header, value };
}

// ---------------------------------------------------------------- columns (84, golden order)

const COLUMNS: readonly Column[] = [
  computed('submissionId', (row) => row.id),
  computed('submittedAt', (row) => dateTime(row.data.submittedAt)),
  field('status', 'status'),
  computed('approvedAutomatically', (row) =>
    row.data.approvalSource === 'automatic-on-submit' ? YES : '',
  ),
  field('businessName', 'businessName'),
  computed('tradingName', (row) =>
    row.data.tradingNameSameAsBusiness === true
      ? text(row.data.businessName)
      : text(row.data.tradingName),
  ),
  computed('businessEntityType', (row) => businessEntityType(row.data)),
  field('cipcNumber', 'cipcNumber'),
  flag('vatRegistered', 'vatRegistered'),
  field('vatNumber', 'vatNumber'),
  field('countryOfBusinessRegistration', 'countryOfBusinessRegistration'),
  field('physicalAddress', 'physicalAddress'),
  computed('postalAddress', (row) =>
    row.data.postalAddressSameAsPhysical === true
      ? text(row.data.physicalAddress)
      : text(row.data.postalAddress),
  ),
  field('contactPersonName', 'contactPersonName'),
  field('contactPosition', 'contactPosition'),
  field('contactEmail', 'contactEmail'),
  field('contactCellPhone', 'contactCellPhone'),
  field('alternativeContactNumber', 'alternativeContactNumber'),
  field('accountsContactName', 'accountsContactName'),
  field('accountsContactEmail', 'accountsContactEmail'),
  field('emergencyContactName', 'emergencyContactName'),
  field('emergencyContactRelationship', 'emergencyContactRelationship'),
  field('emergencyContactCellPhone', 'emergencyContactCellPhone'),
  field('website', 'website'),
  field('facebook', 'facebookHandle'),
  field('instagram', 'instagramHandle'),
  field('tiktok', 'tiktokHandle'),
  field('youtube', 'youtubeHandle'),
  field('otherSocialMedia', 'otherSocialMediaHandle'),
  computed('vendorCategories', (row) => vendorCategories(row.data)),
  field('productDescription', 'productDescription'),
  field('foodItemList', 'foodItemList'),
  flag('citesListedSpecies', 'citesListedSpecies'),
  field('citesPermitNumber', 'citesPermitNumber'),
  field('phytosanitaryPermitNumber', 'phytosanitaryPermitNumber'),
  computed('standSize', (row) => {
    const size = boothSize(row.data);
    return size === null ? '' : VENDOR_STAND_BOOTH_SIZE_LABELS[size];
  }),
  computed(
    'standPositionPreference',
    (row) => getBoothTypeLabel(text(row.data.boothType)) ?? text(row.data.boothType),
  ),
  field('standPositionRequest', 'boothPositionRequest'),
  flag('adjacentStandRequested', 'adjacentBoothRequested'),
  field('adjacentStandVendorName', 'adjacentBoothVendorName'),
  field('specialDisplayRequirements', 'specialDisplayRequirements'),
  computed('tables', (row) => String(wholeCount(row.data.tableCount))),
  computed('chairs', (row) => String(wholeCount(row.data.chairCount))),
  flag('powerRequired', 'powerRequired'),
  field('electricalOutletsRequired', 'electricalOutletsRequired'),
  computed('electricalEquipment', (row) =>
    tableEntries(row.data.electricalEquipmentEntries).map(equipmentRow).join(LIST_SEPARATOR),
  ),
  flag('waterRequired', 'waterRequired'),
  field('waterIntendedUse', 'waterIntendedUse'),
  flag('wastewaterDrainageRequired', 'wastewaterDrainageRequired'),
  field('wastewaterDrainageDetails', 'wastewaterDrainageDetails'),
  field('numberOfStaff', 'staffCount'),
  field('staffSetupDay', 'staffCountSetupDay'),
  field('staffDay1', 'staffCountDay1'),
  field('staffDay2', 'staffCountDay2'),
  field('staffDay3', 'staffCountDay3'),
  field('staffBreakdownDay', 'staffCountBreakdownDay'),
  computed('setupDay', (row) => setupDayLabel(row.data.setupDay)),
  computed('setupSlot', (row) => setupSlotText(row.data.setupSlot)),
  computed('vehicles', (row) =>
    vehiclesForDisplay(row.data).map(formatVehicleForDisplay).join(LIST_SEPARATOR),
  ),
  field('loadInSlotLegacy', 'loadInSlot'),
  field('loadOutSlot', 'loadOutSlot'),
  flag('storageRiskAcknowledged', 'storageRiskAcknowledged'),
  computed('marketingPermission', (row) => marketingPermission(row.data.marketingPermission)),
  field('bio', 'bio'),
  computed('logoUploaded', (row) => (text(row.data.logoPath) === '' ? NO : YES)),
  computed('productPhotoCount', (row) =>
    String(
      countProductPhotoPaths([
        row.data.productPhoto1Path,
        row.data.productPhoto2Path,
        row.data.productPhoto3Path,
      ]),
    ),
  ),
  computed('wasteTypes', (row) =>
    labelledList(row.data.wasteTypes, WASTE_TYPE_LABELS, row.data.wasteTypesOther),
  ),
  computed('paymentMethodsOfferedAtStand', (row) =>
    labelledList(row.data.paymentMethodsAccepted, PAYMENT_METHOD_LABELS),
  ),
  field('publicLiabilityPolicyNumber', 'publicLiabilityInsurancePolicyNumber'),
  field('productLiabilityPolicyNumber', 'productLiabilityInsurancePolicyNumber'),
  computed('foodCertifications', (row) =>
    labelledList(row.data.foodVendorCertifications, FOOD_CERTIFICATION_LABELS),
  ),
  field('foodHandlingCertificateNumber', 'foodHandlingCertificateNumber'),
  field('foodHealthTradingDocumentation', 'foodHealthTradingDocumentation'),
  computed('gasEquipment', (row) =>
    tableEntries(row.data.gasEquipmentEntries).map(gasRow).join(LIST_SEPARATOR),
  ),
  field('paymentReference', 'paymentReference'),
  field('signatureFullName', 'signatureFullName'),
  computed('termsAccepted', (row) => (row.data.termsAccepted === true ? YES : NO)),
  computed('standAmount', (row) => rand(pricing(row.data).stand)),
  computed('tablesAmount', (row) => rand(pricing(row.data).tables)),
  computed('chairsAmount', (row) => rand(pricing(row.data).chairs)),
  computed('orderTotal', (row) => rand(pricing(row.data).total)),
  computed('paymentStatus', (row) => text(row.standOrder?.status) || NOT_STARTED),
  computed('amountPaid', amountPaid),
  computed('paidAt', (row) => (paidOrder(row) === null ? '' : dateTime(row.standOrder?.paidAt))),
];

export const VENDOR_CSV_HEADERS: readonly string[] = COLUMNS.map((column) => column.header);

/** Header line then one line per registration, joined with "\n", with the byte order mark. */
export function buildVendorSubmissionsCsv(rows: readonly VendorCsvRow[]): string {
  const lines = [VENDOR_CSV_HEADERS.map(csvField).join(',')];
  for (const row of rows) {
    lines.push(COLUMNS.map((column) => csvField(column.value(row))).join(','));
  }
  return CSV_BYTE_ORDER_MARK + lines.join('\n');
}

// ---------------------------------------------------------------- handler

export type VendorExportSession<Token> =
  | { ok: true; decodedToken: Token }
  | { ok: false; reason: string };

export interface VendorExportDeps<Token> {
  getSession(): Promise<VendorExportSession<Token>>;
  /** True only for a session holding both review-vendor-applications and export-buyer-data. */
  hasCapabilities(decodedToken: Token): Promise<boolean>;
  loadRows(): Promise<VendorCsvRow[]>;
}

export interface VendorExportResult {
  status: number;
  body: string;
  headers: Record<string, string>;
}

const NO_STORE_HEADERS: Record<string, string> = { 'Cache-Control': NO_STORE };

const EXPORT_HEADERS: Record<string, string> = {
  'Content-Type': 'text/csv; charset=utf-8',
  'Content-Disposition': `attachment; filename="${VENDOR_EXPORT_FILENAME}"`,
  'Cache-Control': NO_STORE,
};

function refusal(status: number, body: string): VendorExportResult {
  return { status, body, headers: NO_STORE_HEADERS };
}

/**
 * 401 for no or an invalid session, 403 for any other session refusal or a missing capability,
 * both before any read; every response is `no-store`. A failed read answers a generic 500 and
 * logs the exception type only, never a row, name or email.
 */
export async function handleVendorSubmissionsExport<Token>(
  deps: VendorExportDeps<Token>,
): Promise<VendorExportResult> {
  const session = await deps.getSession();
  if (!session.ok) {
    const unauthenticated = session.reason === 'no-session' || session.reason === 'invalid-session';
    return unauthenticated
      ? refusal(HTTP_UNAUTHORIZED, 'Unauthorized')
      : refusal(HTTP_FORBIDDEN, 'Forbidden');
  }
  if (!(await deps.hasCapabilities(session.decodedToken))) {
    return refusal(HTTP_FORBIDDEN, 'Forbidden');
  }
  try {
    const rows = await deps.loadRows();
    return { status: HTTP_OK, body: buildVendorSubmissionsCsv(rows), headers: EXPORT_HEADERS };
  } catch (error) {
    console.error('[admin/vendors/export-csv] export failed', {
      exceptionType: error instanceof Error ? error.constructor.name : typeof error,
    });
    return refusal(HTTP_SERVER_ERROR, 'Failed to export vendor registrations.');
  }
}
