// F30-A1 - the single listing-eligibility predicate. Amended by vendor-listing-finish: the basis is
// now approved AND paymentReceived === true AND a live (deployEnv 'live') record.
// Run from the repo root: pnpm exec tsx contracts/checks/launch-weekend/f30/check-a-eligibility.mts
import * as listing from '../../../../lib/vendor-listing.ts';
import { makeChecker } from './_lib.mts';

type Case = { status: string; paymentReceived?: unknown; deployEnv?: unknown; expected: boolean };
const BASIS = 'approved-and-paid';
const cases: Case[] = [
  { status: 'approved', paymentReceived: true, deployEnv: 'live', expected: true },
  { status: 'approved', paymentReceived: false, deployEnv: 'live', expected: false },
  { status: 'approved', deployEnv: 'live', expected: false },
  { status: 'approved', paymentReceived: null, deployEnv: 'live', expected: false },
  { status: 'approved', paymentReceived: 'true', deployEnv: 'live', expected: false },
  { status: 'approved', paymentReceived: 1, deployEnv: 'live', expected: false },
  { status: 'approved', paymentReceived: true, deployEnv: 'beta', expected: false },
  { status: 'approved', paymentReceived: true, expected: false },
  { status: 'submitted', paymentReceived: true, deployEnv: 'live', expected: false },
  { status: 'under-review', paymentReceived: true, deployEnv: 'live', expected: false },
  { status: 'rejected', paymentReceived: true, deployEnv: 'live', expected: false },
  { status: 'Approved', paymentReceived: true, deployEnv: 'live', expected: false },
  { status: ' approved', paymentReceived: true, deployEnv: 'live', expected: false },
  { status: '', paymentReceived: true, deployEnv: 'live', expected: false },
  { status: 'unknown-status', paymentReceived: true, deployEnv: 'live', expected: false },
];
const { eq, ok, finish } = makeChecker('F30-A1 eligibility');
const fn = listing.isVendorListingEligible as ((i: unknown) => boolean) | undefined;
ok('isVendorListingEligible is exported', typeof fn === 'function');
eq('basis constant', (listing as Record<string, unknown>).LISTING_ELIGIBILITY_BASIS, BASIS);
if (typeof fn === 'function') {
  for (const c of cases) {
    const { expected, ...input } = c;
    eq(`eligible(${JSON.stringify(input)})`, fn(input), expected);
  }
}
finish();
