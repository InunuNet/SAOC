import assert from 'node:assert/strict';
import { test } from 'node:test';

import { showDayRange, validateExcludedDays } from './excluded-days-validation';

const SHOW_DAYS = ['2027-09-23', '2027-09-24', '2027-09-25', '2027-09-26'];
const readDays = async (): Promise<string[] | null> => SHOW_DAYS;
const unreachable = async (): Promise<string[] | null> => {
  throw new Error('read must not happen');
};

test('unset and empty lists pass without reading the show window', async () => {
  assert.equal(await validateExcludedDays(undefined, unreachable), true);
  assert.equal(await validateExcludedDays([], unreachable), true);
});

test('a valid show day passes', async () => {
  assert.equal(await validateExcludedDays(['2027-09-23', '2027-09-26'], readDays), true);
});

test('a real date outside the show is refused', async () => {
  assert.equal(await validateExcludedDays(['2026-09-24'], readDays), '"2026-09-24" is not a show day');
});

test('malformed values are refused without reading the show window', async () => {
  const message = (value: string) => `"${value}" is not a YYYY-MM-DD date`;
  assert.equal(await validateExcludedDays(['Thursday'], unreachable), message('Thursday'));
  assert.equal(await validateExcludedDays(['2027-02-31'], unreachable), message('2027-02-31'));
  assert.equal(await validateExcludedDays([2027], unreachable), message('2027'));
});

test('a reversed, unparsable or absurd show window yields no day list', () => {
  assert.equal(showDayRange('2027-09-26T00:00:00Z', '2027-09-23T23:59:59Z'), null);
  assert.equal(showDayRange('not a date', '2027-09-23T23:59:59Z'), null);
  assert.equal(showDayRange(undefined, undefined), null);
  assert.equal(showDayRange('2027-01-01T00:00:00Z', '2027-12-31T00:00:00Z'), null);
  assert.deepEqual(showDayRange('2027-09-22T22:00:00Z', '2027-09-26T21:59:59Z'), SHOW_DAYS);
});

test('a reversed window read as null leaves only the format check', async () => {
  const days = showDayRange('2027-09-26T00:00:00Z', '2027-09-23T23:59:59Z');
  assert.equal(await validateExcludedDays(['2027-09-24'], async () => days), true);
  assert.equal(await validateExcludedDays(['Thursday'], async () => days), '"Thursday" is not a YYYY-MM-DD date');
});

test('an unreadable show window fails open for membership only', async () => {
  const throws = async (): Promise<string[] | null> => {
    throw new Error('network down');
  };
  assert.equal(await validateExcludedDays(['2026-09-24'], throws), true);
  assert.equal(await validateExcludedDays(['2026-09-24'], async () => null), true);
  assert.equal(await validateExcludedDays(['Thursday'], throws), '"Thursday" is not a YYYY-MM-DD date');
});
