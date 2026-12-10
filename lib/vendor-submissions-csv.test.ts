import assert from 'node:assert/strict';
import test from 'node:test';

import { CSV_BYTE_ORDER_MARK } from './csv-field';
import {
  VENDOR_CSV_HEADERS,
  buildVendorSubmissionsCsv,
  handleVendorSubmissionsExport,
  type VendorCsvRow,
  type VendorExportDeps,
} from './vendor-submissions-csv';

const EXPECTED_COLUMN_COUNT = 84;
const SESSION_TOKEN = 'token';

function parse(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const text = csv.slice(CSV_BYTE_ORDER_MARK.length);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

function cellsOf(row: VendorCsvRow): Record<string, string> {
  const [header, cells] = parse(buildVendorSubmissionsCsv([row]));
  return Object.fromEntries(header.map((name, i) => [name, cells[i]]));
}

function row(data: Record<string, unknown>, standOrder: Record<string, unknown> | null = null) {
  return { id: 'Sub1', data, standOrder };
}

test('the header has the 84 golden columns and starts with the byte order mark', () => {
  assert.equal(VENDOR_CSV_HEADERS.length, EXPECTED_COLUMN_COUNT);
  assert.ok(buildVendorSubmissionsCsv([]).startsWith(CSV_BYTE_ORDER_MARK));
});

test('every line has one cell per column', () => {
  const parsed = parse(buildVendorSubmissionsCsv([row({ businessName: 'A' }), row({})]));
  for (const line of parsed) assert.equal(line.length, EXPECTED_COLUMN_COUNT);
});

test('the number of staff has its own column and the per-day columns still read old records', () => {
  const fresh = cellsOf(row({ staffCount: 4 }));
  assert.equal(fresh.numberOfStaff, '4');
  const old = cellsOf(row({ staffCountDay1: 3, staffCountDay2: 5 }));
  assert.equal(old.numberOfStaff, '');
  assert.equal(old.staffDay1, '3');
  assert.equal(old.staffDay2, '5');
});

test('formula leaders are neutralised and quoting follows RFC 4180', () => {
  const cells = cellsOf(
    row({ businessName: '=SUM(A1)', bio: '@x', tradingName: '-1', productDescription: 'a,b' }),
  );
  assert.equal(cells.businessName, "'=SUM(A1)");
  assert.equal(cells.bio, "'@x");
  assert.equal(cells.tradingName, "'-1");
  assert.equal(cells.productDescription, 'a,b');
});

test('a registration with tables, chairs and a paid order is priced and marked paid', () => {
  const cells = cellsOf(
    row(
      { boothSize: 'double', tableCount: 2, chairCount: 4, termsAccepted: true },
      { status: 'paid', amount: 7620 },
    ),
  );
  assert.equal(cells.standSize, '2 Stands (Double) – 5m x 3m');
  assert.equal(cells.standAmount, '6500.00');
  assert.equal(cells.tablesAmount, '800.00');
  assert.equal(cells.chairsAmount, '320.00');
  assert.equal(cells.orderTotal, '7620.00');
  assert.equal(cells.paymentStatus, 'paid');
  assert.equal(cells.amountPaid, '7620.00');
  assert.equal(cells.termsAccepted, 'Yes');
});

test('an unknown stand size gives no stand amount or total, and no order reads not started', () => {
  const cells = cellsOf(row({ tableCount: 1 }));
  assert.equal(cells.standSize, '');
  assert.equal(cells.standAmount, '');
  assert.equal(cells.orderTotal, '');
  assert.equal(cells.tablesAmount, '400.00');
  assert.equal(cells.paymentStatus, 'not started');
  assert.equal(cells.amountPaid, '');
  assert.equal(cells.termsAccepted, 'No');
});

test('a pending order shows its status and no amount paid', () => {
  const cells = cellsOf(row({ boothSize: 'single' }, { status: 'pending', amount: 3500 }));
  assert.equal(cells.paymentStatus, 'pending');
  assert.equal(cells.amountPaid, '');
  assert.equal(cells.paidAt, '');
});

test('legacy vehicle fields and the legacy load-in slot are exported', () => {
  const cells = cellsOf(
    row({
      carRegistrationNumber: 'CA 1',
      otherVehicleRegistrationNumber: 'X 9',
      otherVehicleDescription: 'Horsebox',
      loadInSlot: 'Friday 14:00',
    }),
  );
  assert.equal(cells.vehicles, 'CA 1 (Car); X 9 (Other: Horsebox)');
  assert.equal(cells.loadInSlotLegacy, 'Friday 14:00');
  assert.equal(cells.tables, '0');
  assert.equal(cells.chairs, '0');
});

test('set-up day and slot use their labels; timestamps accept Date and Timestamp shapes', () => {
  const at = new Date('2027-01-05T10:00:00Z');
  const cells = cellsOf(
    row({ setupDay: '2027-09-22', setupSlot: '10:00', submittedAt: { toMillis: () => at.getTime() } }),
  );
  assert.equal(cells.setupDay, 'Wednesday 22 September 2027');
  assert.equal(cells.setupSlot, '10:00–11:00');
  assert.match(cells.submittedAt, /2027/);
  assert.equal(cellsOf(row({ submittedAt: at })).submittedAt, cells.submittedAt);
});

test('lists, equipment tables and "other" entries are labelled', () => {
  const cells = cellsOf(
    row({
      businessEntityType: 'other',
      businessEntityTypeOther: 'Trust',
      wasteTypes: ['general', 'other'],
      wasteTypesOther: 'Sawdust',
      paymentMethodsAccepted: ['cash', 'eft'],
      electricalEquipmentEntries: [{ equipment: 'Fridge', quantity: 2, wattage: '300W', runningTimePerDay: '8h' }],
      gasEquipmentEntries: [{ equipmentType: 'Stove', gasType: 'LPG', cylinderSize: '9kg', cylinderCount: 1 }],
      marketingPermission: 'listing-only',
      logoPath: 'a/b.png',
      productPhoto1Path: 'p1',
      productPhoto3Path: 'p3',
    }),
  );
  assert.equal(cells.businessEntityType, 'Other: Trust');
  assert.equal(cells.wasteTypes, 'General waste; Other: Sawdust');
  assert.equal(cells.paymentMethodsOfferedAtStand, 'Cash; EFT');
  assert.equal(cells.electricalEquipment, 'Fridge x2 300W 8h');
  assert.equal(cells.gasEquipment, 'Stove, LPG, 9kg x1');
  assert.equal(cells.marketingPermission, 'Vendor listing only');
  assert.equal(cells.logoUploaded, 'Yes');
  assert.equal(cells.productPhotoCount, '2');
});

function deps(overrides: Partial<VendorExportDeps<string>>): VendorExportDeps<string> {
  return {
    getSession: async () => ({ ok: true, decodedToken: SESSION_TOKEN }),
    hasCapabilities: async () => true,
    loadRows: async () => [],
    ...overrides,
  };
}

test('handler: no or invalid session is 401, any other session refusal 403, before any read', async () => {
  let loaded = false;
  const loadRows = async () => {
    loaded = true;
    return [];
  };
  for (const [reason, status] of [
    ['no-session', 401],
    ['invalid-session', 401],
    ['not-allowed', 403],
  ] as const) {
    const result = await handleVendorSubmissionsExport(
      deps({ getSession: async () => ({ ok: false, reason }), loadRows }),
    );
    assert.equal(result.status, status);
    assert.equal(result.headers['Cache-Control'], 'no-store');
  }
  assert.equal(loaded, false);
});

test('handler: a missing capability is 403 and nothing is read', async () => {
  let loaded = false;
  const result = await handleVendorSubmissionsExport(
    deps({
      hasCapabilities: async () => false,
      loadRows: async () => {
        loaded = true;
        return [];
      },
    }),
  );
  assert.equal(result.status, 403);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(loaded, false);
});

test('handler: success is a no-store CSV attachment', async () => {
  const result = await handleVendorSubmissionsExport(deps({ loadRows: async () => [row({})] }));
  assert.equal(result.status, 200);
  assert.equal(result.headers['Content-Type'], 'text/csv; charset=utf-8');
  assert.equal(
    result.headers['Content-Disposition'],
    'attachment; filename="vendor-registrations.csv"',
  );
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.ok(result.body.startsWith(CSV_BYTE_ORDER_MARK));
});

test('handler: a failed read is a generic 500 that leaks nothing', async () => {
  const originalError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    const result = await handleVendorSubmissionsExport(
      deps({
        loadRows: async () => {
          throw new Error('secret@example.com failed');
        },
      }),
    );
    assert.equal(result.status, 500);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    assert.ok(!JSON.stringify(logged).includes('secret@example.com'));
    assert.ok(!result.body.includes('secret@example.com'));
  } finally {
    console.error = originalError;
  }
});
