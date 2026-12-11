import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isValidSetupChoice,
  setupChoiceErrors,
  setupSlotLabel,
  setupSlotsForDay,
  VENDOR_SETUP_DAYS,
} from './vendor-setup-slots';

test('three set-up days: Tuesday and Wednesday offer 7 slots, Thursday 3', () => {
  assert.deepEqual(
    VENDOR_SETUP_DAYS.map((day) => [day.value, day.slots.length]),
    [
      ['2027-09-21', 7],
      ['2027-09-22', 7],
      ['2027-09-23', 3],
    ],
  );
});

test('a slot label spans one hour', () => {
  assert.equal(setupSlotLabel('09:00'), '09:00–10:00');
  assert.equal(setupSlotLabel('15:00'), '15:00–16:00');
  assert.equal(setupSlotLabel('not a slot'), 'not a slot');
});

test('setupSlotsForDay is empty for a blank or unknown day', () => {
  assert.deepEqual(setupSlotsForDay(''), []);
  assert.deepEqual(setupSlotsForDay('2027-09-24'), []);
  assert.deepEqual(setupSlotsForDay('2027-09-23'), ['09:00', '10:00', '11:00']);
});

test('isValidSetupChoice accepts an empty choice, a day alone and a day with its own slot', () => {
  assert.ok(isValidSetupChoice(undefined, undefined));
  assert.ok(isValidSetupChoice('', ''));
  assert.ok(isValidSetupChoice('2027-09-21', undefined));
  assert.ok(isValidSetupChoice('2027-09-21', '15:00'));
  assert.ok(isValidSetupChoice('2027-09-23', '11:00'));
});

test('isValidSetupChoice rejects an unknown day, a slot without a day and a slot off that day', () => {
  assert.ok(!isValidSetupChoice('2027-09-24', undefined));
  assert.ok(!isValidSetupChoice(undefined, '09:00'));
  assert.ok(!isValidSetupChoice('2027-09-23', '13:00'));
  assert.ok(!isValidSetupChoice('2027-09-21', '16:00'));
  assert.ok(!isValidSetupChoice('2027-09-21', '9:00'));
});

test('setupChoiceErrors names the key that is wrong', () => {
  assert.deepEqual(setupChoiceErrors(undefined, undefined), []);
  assert.deepEqual(setupChoiceErrors('2027-09-21', '10:00'), []);
  assert.match(setupChoiceErrors('2027-09-24', undefined)[0], /^setupDay /);
  assert.match(setupChoiceErrors('2027-09-23', '13:00')[0], /^setupSlot /);
  assert.match(setupChoiceErrors(undefined, '09:00')[0], /^setupSlot /);
  assert.match(setupChoiceErrors(42, undefined)[0], /^setupDay /);
});
