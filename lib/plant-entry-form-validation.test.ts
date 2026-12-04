import assert from 'node:assert/strict';
import test from 'node:test';

import { PLANT_ENTRY_MAX_PLANTS, isValidSubmissionToken, validatePlantEntryInput } from './plant-entry.ts';
import { PLANT_ENTRY_DECLARATION, PLANT_ENTRY_LABELS, PLANT_ENTRY_TERMS } from './plant-entry-copy.ts';
import {
  EMPTY_PLANT_ROW,
  acceptedErrorSentence,
  INITIAL_PLANT_ENTRY_VALUES,
  addPlantRow,
  buildPlantEntryPayload,
  buildPlantEntryRequestBody,
  newSubmissionToken,
  plantEntryErrorsByField,
  plantEntryFieldId,
  removePlantRow,
  validatePlantEntryFormClientSide,
  type PlantEntryFormValues,
} from './plant-entry-form-validation.ts';

// Fictional grower: no real person's data.
const VALID: PlantEntryFormValues = {
  name: 'Lena',
  surname: 'Moreau',
  societyName: 'Walker Bay Orchid Society',
  contactCell: '+27821234567',
  email: 'lena.test@example.invalid',
  plants: [
    { plantName: 'Test Cattleya', classNumber: '12', nationalShowJudging: 'true', saocJudging: 'false' },
  ],
  diseaseRemoval: true,
  lateEntries: true,
  collection: true,
  declaration: true,
};

function withRows(count: number): PlantEntryFormValues {
  return { ...VALID, plants: Array.from({ length: count }, () => ({ ...VALID.plants[0] })) };
}

test('a complete form has no client errors and the server accepts the same payload', () => {
  assert.deepEqual(validatePlantEntryFormClientSide(VALID), []);
  assert.equal(validatePlantEntryInput(buildPlantEntryPayload(VALID)).valid, true);
});

test('the client check gives fixed, known errors for each kind of mistake', () => {
  const cases: Array<[PlantEntryFormValues, string[]]> = [
    [{ ...VALID, societyName: 'Not A Society' }, ['societyName']],
    [{ ...VALID, email: 'not-an-email' }, ['email']],
    [{ ...VALID, contactCell: '12' }, ['contactCell']],
    [{ ...VALID, name: '123' }, ['name']],
    [{ ...VALID, declaration: false }, ['declaration']],
    [withRows(PLANT_ENTRY_MAX_PLANTS + 1), ['plants']],
    [{ ...VALID, plants: [{ ...VALID.plants[0], nationalShowJudging: '' }] }, ['plants.0.nationalShowJudging']],
  ];
  for (const [values, keys] of cases) {
    const errors = plantEntryErrorsByField(validatePlantEntryFormClientSide(values));
    assert.deepEqual(errors.map((e) => e.key), keys);
  }
  assert.equal(plantEntryErrorsByField(validatePlantEntryFormClientSide(INITIAL_PLANT_ENTRY_VALUES)).length, 13);
});

test("names with an apostrophe, hyphen, space and accent pass the client and the server", () => {
  const values = { ...VALID, name: 'Élise', surname: "O'Brien-Smith van der Merwe" };
  assert.deepEqual(validatePlantEntryFormClientSide(values), []);
  assert.equal(validatePlantEntryInput(buildPlantEntryPayload(values)).valid, true);
});

test('the request body is the payload plus _hp and the token, and nothing else', () => {
  const token = '123e4567-e89b-42d3-a456-426614174000';
  const body = buildPlantEntryRequestBody(VALID, '', token);
  assert.deepEqual(Object.keys(body).sort(), [
    '_hp', 'accepted', 'contactCell', 'email', 'name', 'plants', 'societyName', 'submissionToken', 'surname',
  ]);
  assert.equal(body._hp, '');
  assert.equal(body.submissionToken, token);
  assert.equal(buildPlantEntryRequestBody(VALID, 'spam', token)._hp, 'spam');
});

test('newSubmissionToken is a valid v4 token with or without crypto.randomUUID', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID');
  try {
    assert.equal(isValidSubmissionToken(newSubmissionToken()), true);
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
    const first = newSubmissionToken();
    assert.equal(isValidSubmissionToken(first), true);
    assert.notEqual(first, newSubmissionToken());
  } finally {
    if (original) Object.defineProperty(globalThis.crypto, 'randomUUID', original);
    else Reflect.deleteProperty(globalThis.crypto, 'randomUUID');
  }
});

test('the payload never carries a code, an id, a status or a time, and trims email and cell', () => {
  const payload = buildPlantEntryPayload({
    ...VALID,
    email: '  lena.test@example.invalid ',
    contactCell: ' +27821234567 ',
  });
  assert.deepEqual(Object.keys(payload).sort(), [
    'accepted',
    'contactCell',
    'email',
    'name',
    'plants',
    'societyName',
    'surname',
  ]);
  assert.equal(payload.email, 'lena.test@example.invalid');
  assert.equal(payload.contactCell, '+27821234567');
  assert.deepEqual(Object.keys(payload.plants[0]).sort(), [
    'classNumber',
    'nationalShowJudging',
    'plantName',
    'saocJudging',
  ]);
});

test('an unanswered judging choice is flagged, a No is a valid answer', () => {
  const unanswered = { ...VALID, plants: [{ ...VALID.plants[0], saocJudging: '' as const }] };
  assert.deepEqual(
    plantEntryErrorsByField(validatePlantEntryFormClientSide(unanswered)).map((e) => e.key),
    ['plants.0.saocJudging'],
  );
  const no = { ...VALID, plants: [{ ...VALID.plants[0], nationalShowJudging: 'false' as const }] };
  assert.deepEqual(validatePlantEntryFormClientSide(no), []);
});

test('errors are one sentence per field, in on-screen order, in her labels', () => {
  const errors = plantEntryErrorsByField(validatePlantEntryFormClientSide(INITIAL_PLANT_ENTRY_VALUES));
  assert.deepEqual(
    errors.map((e) => e.key),
    [
      'name',
      'surname',
      'societyName',
      'contactCell',
      'email',
      'plants.0.plantName',
      'plants.0.classNumber',
      'plants.0.nationalShowJudging',
      'plants.0.saocJudging',
      'diseaseRemoval',
      'lateEntries',
      'collection',
      'declaration',
    ],
  );
  const message = (key: string) => errors.find((e) => e.key === key)?.message;
  assert.equal(message('name'), `${PLANT_ENTRY_LABELS.name} is required.`);
  assert.equal(message('plants.0.plantName'), `${PLANT_ENTRY_LABELS.plantName} 1 is required.`);
  assert.equal(message('declaration'), acceptedErrorSentence(PLANT_ENTRY_DECLARATION));
  const term4 = PLANT_ENTRY_TERMS.find((term) => term.number === 4);
  assert.equal(message('diseaseRemoval'), acceptedErrorSentence(term4?.text ?? ''));
});

test('a bad value is invalid, not required', () => {
  const errors = plantEntryErrorsByField(
    validatePlantEntryFormClientSide({ ...VALID, email: 'nope', contactCell: '1' }),
  );
  assert.deepEqual(errors, [
    { key: 'contactCell', message: `${PLANT_ENTRY_LABELS.contactCell} is invalid.` },
    { key: 'email', message: `${PLANT_ENTRY_LABELS.email} is invalid.` },
  ]);
});

test('errors on a later line carry that line number and sort after an earlier line', () => {
  const rows = withRows(3);
  rows.plants[2] = { ...rows.plants[2], plantName: '' };
  rows.plants[1] = { ...rows.plants[1], classNumber: '' };
  const errors = plantEntryErrorsByField(validatePlantEntryFormClientSide(rows));
  assert.deepEqual(errors, [
    { key: 'plants.1.classNumber', message: `${PLANT_ENTRY_LABELS.classNumber} 2 is required.` },
    { key: 'plants.2.plantName', message: `${PLANT_ENTRY_LABELS.plantName} 3 is required.` },
  ]);
});

test('server field errors map to the same fields and sentences', () => {
  const errors = plantEntryErrorsByField([
    'societyName is invalid',
    'plants[1].plantName is required and must be a non-empty string',
    'accepted.collection must be true',
  ]);
  assert.deepEqual(
    errors.map((e) => e.key),
    ['societyName', 'plants.1.plantName', 'collection'],
  );
});

test('an unmapped message falls back to the vendor form line, never the raw text', () => {
  const [only] = plantEntryErrorsByField(['input must be an object']);
  assert.equal(only.key, 'form');
  assert.equal(only.message, 'Please check the highlighted fields.');
});

test('field ids match the vendor form id contract', () => {
  assert.equal(plantEntryFieldId('name'), 'vendor-register-name');
  assert.equal(plantEntryFieldId('plants.2.plantName'), 'vendor-register-plants-2-plantName');
});

test('add stops at the cap, remove keeps the last line and drops only the chosen one', () => {
  assert.equal(addPlantRow(withRows(PLANT_ENTRY_MAX_PLANTS).plants).length, PLANT_ENTRY_MAX_PLANTS);
  const added = addPlantRow([VALID.plants[0]]);
  assert.deepEqual(added[1], EMPTY_PLANT_ROW);
  assert.notEqual(added[1], EMPTY_PLANT_ROW, 'a fresh object, never the shared constant');

  const three = [
    { ...EMPTY_PLANT_ROW, plantName: 'A' },
    { ...EMPTY_PLANT_ROW, plantName: 'B' },
    { ...EMPTY_PLANT_ROW, plantName: 'C' },
  ];
  assert.deepEqual(removePlantRow(three, 1).map((row) => row.plantName), ['A', 'C']);
  assert.equal(removePlantRow([three[0]], 0).length, 1);
});

test('every tick-box error drops the own full stop of the term sentence and ends with exactly one', () => {
  const errors = plantEntryErrorsByField(
    validatePlantEntryFormClientSide({
      ...VALID,
      diseaseRemoval: false,
      lateEntries: false,
      collection: false,
      declaration: false,
    }),
  );
  const accepted = errors.filter((entry) =>
    ['diseaseRemoval', 'lateEntries', 'collection', 'declaration'].includes(entry.key),
  );
  assert.equal(accepted.length, 4);
  for (const { message } of accepted) {
    assert.ok(!message.includes('. must'), message);
    assert.ok(message.endsWith(' must be accepted.'), message);
    assert.ok(!message.endsWith('..'), message);
  }
  const term8 = PLANT_ENTRY_TERMS.find((term) => term.number === 8);
  assert.ok(term8);
  const text = term8.text.replace(/[.\s]+$/, '');
  assert.equal(acceptedErrorSentence(term8.text), `${text} must be accepted.`);
  assert.ok(acceptedErrorSentence(term8.text).includes('orderly format by alphabetical order'), 'inner text kept');
});
