import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PLANT_ENTRY_CLOSES_AT,
  PLANT_ENTRY_MAX_PLANTS,
  PLANT_ENTRY_SOCIETIES,
  buildPlantEntry,
  formatGrowerCode,
  growerInitials,
  isPlantEntryOpen,
  plantIds,
  validatePlantEntryInput,
  type PlantEntryDraft,
} from './plant-entry.ts';

const NOW = new Date('2027-01-10T08:00:00Z');

function draft(): Record<string, unknown> {
  return {
    name: 'Lee-Ann',
    surname: 'McCleland',
    societyName: 'Walker Bay Orchid Society',
    contactCell: '+27821234567',
    email: 'grower@example.com',
    plants: [
      { plantName: 'Disa uniflora', classNumber: '12', nationalShowJudging: true, saocJudging: false },
      { plantName: 'Paph Test', classNumber: '7a', nationalShowJudging: false, saocJudging: true },
    ],
    accepted: { diseaseRemoval: true, lateEntries: true, collection: true, declaration: true },
  };
}

function errorsFor(mutate: (d: Record<string, unknown>) => void): string[] {
  const d = draft();
  mutate(d);
  return validatePlantEntryInput(d).errors;
}

function plantRow(d: Record<string, unknown>, index: number): Record<string, unknown> {
  return (d.plants as Array<Record<string, unknown>>)[index];
}

function findUndefined(value: unknown, where: string): string | null {
  if (value === null || typeof value !== 'object' || value instanceof Date) return null;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child === undefined) return `${where}.${key}`;
    const deeper = findUndefined(child, `${where}.${key}`);
    if (deeper) return deeper;
  }
  return null;
}

test('society table: 22 rows, unique codes, no QQ, codes are two capitals', () => {
  assert.equal(PLANT_ENTRY_SOCIETIES.length, 22);
  const codes = PLANT_ENTRY_SOCIETIES.map((s) => s.code);
  assert.equal(new Set(codes).size, 22);
  assert.ok(!codes.includes('QQ'));
  assert.ok(codes.every((code) => /^[A-Z]{2}$/.test(code)));
  assert.equal(PLANT_ENTRY_SOCIETIES[11].name, 'Orchid Society of the Southern Cape');
});

test('initials: her examples, accents, case, ligatures and Nordic letters', () => {
  assert.equal(growerInitials('Lee-Ann', 'McCleland'), 'LM');
  assert.equal(growerInitials('Barry', 'Deutschman'), 'BD');
  assert.equal(growerInitials('Élise', 'Ödendaal'), 'EO');
  assert.equal(growerInitials('  lee-ann', 'mcCleland'), 'LM');
  assert.equal(growerInitials('Ångström', 'Çelik'), 'AC');
  assert.equal(growerInitials('Øystein', 'Łukasz'), 'OL');
  assert.equal(growerInitials('Ünal', 'Žižek'), 'UZ');
});

test('initials: a part with no letter first gives empty, never a partial code', () => {
  assert.equal(growerInitials('3rd', 'Smith'), '');
  assert.equal(growerInitials('', 'Smith'), '');
  assert.equal(growerInitials('Anna', '(x)'), '');
  assert.equal(growerInitials('李', 'Wei'), '');
});

test('grower code: her two worked examples', () => {
  const lm = { name: 'Lee-Ann', surname: 'McCleland', growerNumber: 3, societyCode: 'SS' };
  assert.equal(formatGrowerCode(lm), 'LM3-SS');
  const bd = { name: 'Barry', surname: 'Deutschman', growerNumber: 15, societyCode: 'DD' };
  assert.equal(formatGrowerCode(bd), 'BD15-DD');
});

test('grower code: refuses any part that could give a malformed id', () => {
  const ok = { name: 'A', surname: 'B', growerNumber: 1, societyCode: 'SS' };
  for (const growerNumber of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(() => formatGrowerCode({ ...ok, growerNumber }), /growerNumber/);
  }
  for (const societyCode of ['', 'S', 'sss', 'S/', 'ss', '12']) {
    assert.throws(() => formatGrowerCode({ ...ok, societyCode }), /societyCode/);
  }
  assert.throws(() => formatGrowerCode({ ...ok, name: '1' }), /letter/);
});

test('every formed code is a safe document id for any letters and numbers', () => {
  const names = ['Élise', 'Ödendaal', 'o/x', 'Ñandú', 'ß', 'Þór'];
  for (const name of names) {
    for (const society of PLANT_ENTRY_SOCIETIES) {
      for (const growerNumber of [1, 9, 10, 12345]) {
        let code: string | null = null;
        try {
          code = formatGrowerCode({ name, surname: name, growerNumber, societyCode: society.code });
        } catch {
          code = null;
        }
        if (code !== null) assert.match(code, /^[A-Z]{2}[0-9]+-[A-Z]{2}$/);
      }
    }
  }
});

test('plant ids: grower code, dash, line number from 1', () => {
  assert.deepEqual(plantIds('LM3-SS', 3), ['LM3-SS-1', 'LM3-SS-2', 'LM3-SS-3']);
  assert.deepEqual(plantIds('LM3-SS', 0), []);
  assert.throws(() => plantIds('LM3-SS', -1));
  assert.throws(() => plantIds('LM3-SS', 1.5));
});

test('validation: a good draft passes with no errors', () => {
  assert.deepEqual(validatePlantEntryInput(draft()), { valid: true, errors: [] });
});

test('validation: not an object (string, null, array, number)', () => {
  for (const input of ['x', null, [], 7, undefined]) {
    assert.equal(validatePlantEntryInput(input).valid, false);
  }
});

test('validation: blank, missing and non-string required strings', () => {
  for (const field of ['name', 'surname', 'societyName', 'contactCell', 'email']) {
    for (const value of ['', '   ', undefined, 5, null]) {
      const errors = errorsFor((d) => {
        d[field] = value;
      });
      assert.ok(errors.includes(`${field} is required and must be a non-empty string`), `${field}`);
    }
  }
});

test('validation: over-long strings', () => {
  const long = 'x'.repeat(300);
  assert.ok(errorsFor((d) => { d.name = long; }).includes('name must be at most 100 characters'));
  assert.ok(errorsFor((d) => { d.surname = long; }).includes('surname must be at most 100 characters'));
  assert.ok(errorsFor((d) => { d.email = `${long}@example.com`; }).includes('email must be at most 254 characters'));
  assert.ok(errorsFor((d) => { plantRow(d, 0).plantName = long; }).includes('plants[0].plantName must be at most 200 characters'));
  assert.ok(errorsFor((d) => { plantRow(d, 1).classNumber = long; }).includes('plants[1].classNumber must be at most 50 characters'));
});

test('validation: name and surname must start with a letter', () => {
  assert.ok(errorsFor((d) => { d.name = '3rd'; }).includes('name is invalid: 3rd'));
  assert.ok(errorsFor((d) => { d.surname = '(x)'; }).includes('surname is invalid: (x)'));
});

test('validation: society must be exactly one of her names', () => {
  for (const value of ['Made Up Orchid Society', 'SS', 'walker bay orchid society', 'Walker Bay Orchid Society ']) {
    assert.ok(errorsFor((d) => { d.societyName = value; }).some((e) => e.startsWith('societyName is invalid')), value);
  }
  for (const society of PLANT_ENTRY_SOCIETIES) {
    assert.equal(errorsFor((d) => { d.societyName = society.name; }).length, 0, society.name);
  }
});

test('validation: email and phone', () => {
  assert.ok(errorsFor((d) => { d.email = 'not-an-email'; }).includes('email must be a valid email address'));
  assert.ok(errorsFor((d) => { d.contactCell = '0821234567'; }).includes('contactCell must be a valid phone number'));
  assert.ok(errorsFor((d) => { d.contactCell = '+27 82'; }).includes('contactCell must be a valid phone number'));
});

test('validation: plant count 0, 1, 50 and 51', () => {
  const rows = (count: number) =>
    Array.from({ length: count }, () => ({ plantName: 'X', classNumber: '1', nationalShowJudging: true, saocJudging: true }));
  assert.ok(errorsFor((d) => { d.plants = []; }).includes('plants is required and must be a non-empty array'));
  assert.ok(errorsFor((d) => { d.plants = 'x'; }).includes('plants is required and must be a non-empty array'));
  assert.deepEqual(errorsFor((d) => { d.plants = rows(1); }), []);
  assert.deepEqual(errorsFor((d) => { d.plants = rows(PLANT_ENTRY_MAX_PLANTS); }), []);
  assert.ok(errorsFor((d) => { d.plants = rows(PLANT_ENTRY_MAX_PLANTS + 1); }).includes('plants must contain at most 50 rows'));
});

test('validation: plant rows, judging answers must be booleans', () => {
  assert.ok(errorsFor((d) => { (d.plants as unknown[])[0] = 'row'; }).includes('plants[0] must be an object'));
  assert.ok(errorsFor((d) => { plantRow(d, 0).plantName = ''; }).includes('plants[0].plantName is required and must be a non-empty string'));
  assert.ok(errorsFor((d) => { plantRow(d, 1).classNumber = '  '; }).includes('plants[1].classNumber is required and must be a non-empty string'));
  for (const value of ['yes', 1, 0, null, undefined, 'true']) {
    assert.ok(errorsFor((d) => { plantRow(d, 0).saocJudging = value; }).includes('plants[0].saocJudging must be a boolean'));
    assert.ok(errorsFor((d) => { plantRow(d, 1).nationalShowJudging = value; }).includes('plants[1].nationalShowJudging must be a boolean'));
  }
});

test('validation: every accepted flag must be literally true', () => {
  for (const key of ['diseaseRemoval', 'lateEntries', 'collection', 'declaration']) {
    for (const value of [false, 'true', 1, null, undefined]) {
      const errors = errorsFor((d) => {
        (d.accepted as Record<string, unknown>)[key] = value;
      });
      assert.ok(errors.includes(`accepted.${key} must be true`), `${key}=${String(value)}`);
    }
  }
  assert.ok(errorsFor((d) => { d.accepted = undefined; }).includes('accepted must be an object'));
  assert.ok(errorsFor((d) => { d.accepted = true; }).includes('accepted must be an object'));
});

test('validation: collects every error at once', () => {
  const result = validatePlantEntryInput({ name: '', plants: [], accepted: {} });
  assert.equal(result.valid, false);
  assert.ok(result.errors.length >= 9, result.errors.join('|'));
});

test('builder: system fields are system set, hostile extras dropped', () => {
  const hostile = {
    ...draft(),
    growerCode: 'HACK-1',
    growerNumber: 999,
    status: 'received',
    submittedAt: new Date('2000-01-01T00:00:00Z'),
    societyCode: 'ZZ',
    isAdmin: true,
    plants: (draft().plants as Array<Record<string, unknown>>).map((p) => ({ ...p, plantId: 'FORGED', extra: 1 })),
  };
  const doc = buildPlantEntry(hostile as unknown as PlantEntryDraft, { growerNumber: 3, now: NOW });
  assert.equal(doc.growerCode, 'LM3-SS');
  assert.equal(doc.growerNumber, 3);
  assert.equal(doc.societyCode, 'SS');
  assert.equal(doc.status, 'submitted');
  assert.equal(doc.submittedAt.getTime(), NOW.getTime());
  assert.deepEqual(doc.plants.map((p) => p.plantId), ['LM3-SS-1', 'LM3-SS-2']);
  assert.equal('isAdmin' in doc, false);
  assert.equal('extra' in doc.plants[0], false);
});

test('builder: leaves no undefined own property, at any depth', () => {
  const doc = buildPlantEntry(draft() as unknown as PlantEntryDraft, { growerNumber: 1, now: NOW });
  assert.equal(findUndefined(doc, 'doc'), null);
  assert.deepEqual(Object.keys(doc).sort(), [
    'accepted', 'contactCell', 'email', 'growerCode', 'growerNumber', 'name', 'plants',
    'societyCode', 'societyName', 'status', 'submittedAt', 'surname',
  ]);
});

test('builder: submittedAt is a copy, not the caller\'s Date', () => {
  const now = new Date(NOW);
  const doc = buildPlantEntry(draft() as unknown as PlantEntryDraft, { growerNumber: 1, now });
  assert.notEqual(doc.submittedAt, now);
});

test('builder: refuses a society outside the table', () => {
  const bad = { ...draft(), societyName: 'Nope' } as unknown as PlantEntryDraft;
  assert.throws(() => buildPlantEntry(bad, { growerNumber: 1, now: NOW }), /society/);
});

test('closing instant: 22 Sept 2027 12:00 SAST is 10:00 UTC, one constant, both sides', () => {
  assert.equal(PLANT_ENTRY_CLOSES_AT.toISOString(), '2027-09-22T10:00:00.000Z');
  assert.equal(isPlantEntryOpen(new Date('2027-09-22T09:59:59.999Z')), true);
  assert.equal(isPlantEntryOpen(new Date('2027-09-22T10:00:00.000Z')), false);
  assert.equal(isPlantEntryOpen(new Date('2027-09-22T10:00:00.001Z')), false);
  assert.equal(isPlantEntryOpen(new Date('2027-09-22T09:00:00.000Z')), true);
  assert.equal(isPlantEntryOpen(new Date('2026-12-04T00:00:00Z')), true);
  assert.equal(isPlantEntryOpen(new Date('2028-01-01T00:00:00Z')), false);
});
