import assert from 'node:assert/strict';
import test from 'node:test';

import { resolve } from './admin-roles.ts';
import { visibleNavGroups } from './admin-nav-config.ts';
import { PLANT_ENTRY_LABELS } from './plant-entry-copy.ts';
import {
  REGISTER_COLUMNS,
  buildRegisterCsv,
  registerRows,
  sortEntriesBySurname,
} from './plant-entry-register.ts';
import { parseStoredEntry } from './plant-entry-register-store.ts';

interface EntryInput {
  name: string;
  surname: string;
  growerNumber: number;
  plants?: Array<{ plantName: string; classNumber?: string; national?: boolean; saoc?: boolean }>;
  societyName?: string;
  email?: string;
  contactCell?: string;
}

function entry(input: EntryInput) {
  const growerCode = `${input.name.charAt(0)}${input.surname.charAt(0)}${input.growerNumber}SS`;
  return {
    name: input.name,
    surname: input.surname,
    societyName: input.societyName ?? 'Some Society',
    contactCell: input.contactCell ?? '0821234567',
    email: input.email ?? 'grower@example.org',
    growerCode,
    growerNumber: input.growerNumber,
    plants: (input.plants ?? [{ plantName: 'Plant' }]).map((plant, index) => ({
      plantName: plant.plantName,
      classNumber: plant.classNumber ?? '12',
      nationalShowJudging: plant.national ?? true,
      saocJudging: plant.saoc ?? false,
      plantId: `${growerCode}-${index + 1}`,
    })),
  };
}

const CAPABILITY = 'view-plant-entries';

test('the capability is held by manager and owner, and not by door staff or an unknown role', () => {
  assert.equal(resolve(['manager']).has(CAPABILITY), true);
  assert.equal(resolve(['owner']).has(CAPABILITY), true);
  assert.equal(resolve(['door-staff']).has(CAPABILITY), false);
  assert.equal(resolve(['volunteer']).has(CAPABILITY), false);
  assert.equal(resolve([]).has(CAPABILITY), false);
});

test('the nav row shows only with the capability', () => {
  const ids = (canViewPlantEntries: boolean | undefined) =>
    visibleNavGroups({ canReviewVendors: true, canManagePaymentSettings: true, canViewPlantEntries })
      .flatMap((group) => group.items)
      .map((item) => item.id);
  assert.ok(ids(true).includes('plant-entries'));
  assert.ok(!ids(false).includes('plant-entries'));
  assert.ok(!ids(undefined).includes('plant-entries'));
});

test('entries are ordered by surname, ties by name then by grower number, input untouched', () => {
  const input = [
    entry({ name: 'Zelda', surname: 'smith', growerNumber: 5 }),
    entry({ name: 'Anna', surname: 'Smith', growerNumber: 9 }),
    entry({ name: 'Anna', surname: 'Smith', growerNumber: 2 }),
    entry({ name: 'Bea', surname: 'Adams', growerNumber: 7 }),
  ];
  const before = input.map((item) => item.growerNumber);
  const sorted = sortEntriesBySurname(input).map((item) => item.growerNumber);
  assert.deepEqual(sorted, [7, 2, 9, 5]);
  assert.deepEqual(input.map((item) => item.growerNumber), before);
});

test('the order does not depend on the order Firestore returned', () => {
  const entries = [
    entry({ name: 'A', surname: 'Moll', growerNumber: 3 }),
    entry({ name: 'A', surname: 'Moll', growerNumber: 1 }),
    entry({ name: 'B', surname: 'Abel', growerNumber: 2 }),
  ];
  const forward = registerRows(entries).map((row) => row.rowId);
  const backward = registerRows([...entries].reverse()).map((row) => row.rowId);
  assert.deepEqual(forward, backward);
});

test('one row per plant carries the grower columns and Yes/No judging', () => {
  const rows = registerRows([
    entry({
      name: 'Anna',
      surname: 'Smith',
      growerNumber: 1,
      plants: [
        { plantName: 'First', national: true, saoc: false },
        { plantName: 'Second', national: false, saoc: true },
        { plantName: 'Third' },
      ],
    }),
  ]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.plantName), ['First', 'Second', 'Third']);
  assert.deepEqual(rows.map((row) => row.nationalShowJudging), ['Yes', 'No', 'Yes']);
  assert.deepEqual(rows.map((row) => row.saocJudging), ['No', 'Yes', 'No']);
  assert.ok(rows.every((row) => row.surname === 'Smith' && row.email === 'grower@example.org'));
});

test('the CSV header is her field labels in order and the body starts with the byte order mark', () => {
  const csv = buildRegisterCsv([]);
  assert.ok(csv.startsWith('﻿'));
  const header = csv.slice(1);
  assert.equal(header, REGISTER_COLUMNS.map((column) => column.label).join(','));
  for (const label of [
    PLANT_ENTRY_LABELS.surname,
    PLANT_ENTRY_LABELS.plantId,
    PLANT_ENTRY_LABELS.growerCode,
    PLANT_ENTRY_LABELS.nationalShowJudging,
  ]) {
    assert.ok(header.includes(label), label);
  }
});

test('the CSV has a row per plant and neutralises, quotes and escapes hostile values', () => {
  const csv = buildRegisterCsv(
    registerRows([
      entry({
        name: '=SUM(A1)',
        surname: 'Smith',
        growerNumber: 1,
        societyName: 'Plus, Society',
        email: '@evil.example',
        contactCell: '+27821234567',
        plants: [
          { plantName: 'He said "hello"', classNumber: '-5' },
          { plantName: 'Line one\nline two' },
        ],
      }),
    ]),
  );
  const body = csv.slice(1);
  assert.ok(body.includes("'=SUM(A1)"));
  assert.ok(body.includes('"Plus, Society"'));
  assert.ok(body.includes("'@evil.example"));
  assert.ok(body.includes("'+27821234567"));
  assert.ok(body.includes('"He said ""hello"""'));
  assert.ok(body.includes("'-5"));
  assert.ok(body.includes('"Line one\nline two"'));
  // Every cell that starts a formula is prefixed: no raw leader begins a field.
  for (const line of body.split('\n').slice(1)) {
    assert.ok(!/(^|,)[=+\-@]/.test(line), line);
  }
});

test('a stored entry that is malformed fails fast naming only its id', () => {
  const good = entry({ name: 'Anna', surname: 'Smith', growerNumber: 1 });
  assert.equal(parseStoredEntry('AS1SS', good).growerCode, good.growerCode);
  assert.throws(
    () => parseStoredEntry('AS1SS', { ...good, email: 42 }),
    (error: Error) => error.message.includes('AS1SS') && !error.message.includes('42'),
  );
  assert.throws(() => parseStoredEntry('AS1SS', { ...good, plants: 'nope' }), /invalid plants/);
  assert.throws(() => parseStoredEntry('AS1SS', null), /not an object/);
});
