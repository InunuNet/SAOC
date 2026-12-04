import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateExcludedDays } from './excluded-days-validation';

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

test('an unreadable show window fails open for membership only', async () => {
  const throws = async (): Promise<string[] | null> => {
    throw new Error('network down');
  };
  assert.equal(await validateExcludedDays(['2026-09-24'], throws), true);
  assert.equal(await validateExcludedDays(['2026-09-24'], async () => null), true);
  assert.equal(await validateExcludedDays(['Thursday'], throws), '"Thursday" is not a YYYY-MM-DD date');
});
