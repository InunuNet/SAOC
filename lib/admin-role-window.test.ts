import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { DecodedIdToken } from 'firebase-admin/auth';

process.env['ADMIN_EMAIL_ALLOWLIST'] = 'staff@example.org';

import {
  SHOW_ROLE_GRACE_MS,
  hasCapability,
  resolveRoleCapabilitiesForShow,
  type ShowWindow,
  type ShowWindowLookup,
} from './admin-auth';
import { CAPABILITIES, resolve, type Capability } from './admin-roles';

// Day boundaries: every instant below is UTC (Firestore and Sanity store UTC). The show window is
// 23 Sept 00:00 SAST to 26 Sept 23:59:59 SAST 2027; South Africa is a fixed UTC+2 (no DST).
const SHOW_ID = 'nationalShow';
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW: ShowWindow = {
  startDate: new Date('2027-09-22T22:00:00Z'),
  endDate: new Date('2027-09-26T21:59:59Z'),
};
const END_PLUS_7D = new Date(WINDOW.endDate.getTime() + 7 * DAY_MS);
const lookup: ShowWindowLookup = (id) => (id === SHOW_ID ? WINDOW : null);
const noShow: ShowWindowLookup = () => null;

const token = (roles: unknown, extra: Record<string, unknown> = {}): DecodedIdToken =>
  ({
    uid: 'u',
    email: 'staff@example.org',
    email_verified: true,
    admin: true,
    ...(roles === undefined ? {} : { roles }),
    ...extra,
  }) as unknown as DecodedIdToken; // test fixture: only the claims the gate reads

const MANAGER = token({ [SHOW_ID]: ['manager'] });
const DOOR = token({ [SHOW_ID]: ['door-staff'] });
const OWNER = token({ '*': ['owner'] });

const can = (
  tok: DecodedIdToken,
  cap: Capability,
  now: Date,
  lk: ShowWindowLookup = lookup,
  checkinTestingOn?: unknown,
) =>
  hasCapability(tok, SHOW_ID, cap, {
    now,
    lookupShowWindow: lk,
    // test-only: deliberately passes non-boolean values to prove only the literal true opens
    ...(checkinTestingOn === undefined ? {} : { checkinTestingOn: checkinTestingOn as boolean }),
  });

const capsAt = (roleName: string, now: Date, checkinTestingOn?: boolean): Capability[] =>
  [...resolveRoleCapabilitiesForShow({ [SHOW_ID]: [roleName] }, SHOW_ID, {
    now,
    lookupShowWindow: lookup,
    ...(checkinTestingOn === undefined ? {} : { checkinTestingOn }),
  })].sort();

const INSTANTS: Record<string, Date> = {
  'granted today, before the show': new Date('2026-12-04T10:00:00Z'),
  'one ms before the show opens': new Date('2027-09-22T21:59:59.999Z'),
  'during the show': new Date('2027-09-24T10:00:00Z'),
  'exact end instant': WINDOW.endDate,
  'day 7 after the show ends': new Date('2027-10-03T10:00:00Z'),
  'exactly 7 days after the end instant': END_PLUS_7D,
};

test('grace constant is exactly seven 24-hour days', () => {
  assert.equal(SHOW_ROLE_GRACE_MS, 7 * DAY_MS);
});

for (const [label, now] of Object.entries(INSTANTS)) {
  test(`manager is honoured: ${label}`, () => {
    assert.equal(can(MANAGER, 'view-admin-dashboard', now), true);
    assert.equal(can(MANAGER, 'review-vendor-applications', now), true);
  });
}

test('manager day 8 after the show is refused, testing on or not', () => {
  const day8 = new Date('2027-10-04T10:00:00Z');
  assert.equal(can(MANAGER, 'view-admin-dashboard', day8), false);
  assert.equal(can(MANAGER, 'view-admin-dashboard', day8, lookup, true), false);
});

test('manager boundary: SAST 3 Oct 23:59:59 allowed, 4 Oct 00:00:00 refused, +1 ms refused', () => {
  assert.equal(can(MANAGER, 'view-admin-dashboard', new Date('2027-10-03T21:59:59Z')), true);
  assert.equal(can(MANAGER, 'view-admin-dashboard', new Date('2027-10-03T22:00:00Z')), false);
  assert.equal(can(MANAGER, 'view-admin-dashboard', new Date(END_PLUS_7D.getTime() + 1)), false);
});

test('manager is not affected by check-in testing being off or on before the show', () => {
  const today = INSTANTS['granted today, before the show']!;
  assert.equal(can(MANAGER, 'view-admin-dashboard', today, lookup, false), true);
  assert.equal(can(MANAGER, 'view-admin-dashboard', today, lookup, true), true);
});

test('door staff: closed before the show with testing absent, off, or a non-true value', () => {
  const today = INSTANTS['granted today, before the show']!;
  assert.equal(can(DOOR, 'scan-checkin', today), false);
  assert.equal(can(DOOR, 'scan-checkin', today, lookup, false), false);
  for (const v of ['true', 1, 'yes', {}, [], null]) {
    assert.equal(can(DOOR, 'scan-checkin', today, lookup, v), false, String(v));
  }
});

test('door staff: open with testing on, before and after the show, even with no show window', () => {
  const today = INSTANTS['granted today, before the show']!;
  assert.equal(can(DOOR, 'scan-checkin', today, lookup, true), true);
  assert.equal(can(DOOR, 'scan-checkin', today, noShow, true), true);
  assert.equal(can(DOOR, 'scan-checkin', new Date('2028-06-01T00:00:00Z'), lookup, true), true);
});

test('door staff: open on show days with testing off; exact window ends are inclusive', () => {
  assert.equal(can(DOOR, 'scan-checkin', INSTANTS['during the show']!, lookup, false), true);
  assert.equal(can(DOOR, 'scan-checkin', WINDOW.startDate, lookup, false), true);
  assert.equal(can(DOOR, 'scan-checkin', WINDOW.endDate, lookup, false), true);
});

test('door staff: closed one ms outside the window (SAST midnight edges) and in the grace days', () => {
  assert.equal(can(DOOR, 'scan-checkin', new Date(WINDOW.startDate.getTime() - 1), lookup, false), false);
  assert.equal(can(DOOR, 'scan-checkin', new Date(WINDOW.endDate.getTime() + 1), lookup, false), false);
  assert.equal(can(DOOR, 'scan-checkin', INSTANTS['day 7 after the show ends']!, lookup, false), false);
  assert.equal(can(DOOR, 'scan-checkin', END_PLUS_7D, lookup, false), false);
});

test('door staff with no show window and testing off is closed, even on a show date', () => {
  assert.equal(can(DOOR, 'scan-checkin', INSTANTS['during the show']!, noShow, false), false);
});

test('door staff grant for another show id stays closed with testing on', () => {
  const other = token({ otherShow: ['door-staff'] });
  assert.equal(can(other, 'scan-checkin', INSTANTS['during the show']!, lookup, true), false);
});

test('no show configured: nobody in the show-scoped roles gets in, at any time (testing off)', () => {
  for (const now of Object.values(INSTANTS)) {
    assert.equal(can(MANAGER, 'view-admin-dashboard', now, noShow), false);
    assert.equal(can(DOOR, 'scan-checkin', now, noShow), false);
    assert.equal(can(MANAGER, 'view-admin-dashboard', now, noShow, true), false);
  }
  // Default lookup (none supplied) is also closed.
  assert.equal(hasCapability(MANAGER, SHOW_ID, 'view-admin-dashboard'), false);
});

test('a grant for a different show id is refused', () => {
  const other = token({ otherShow: ['manager'] });
  assert.equal(can(other, 'view-admin-dashboard', INSTANTS['during the show']!), false);
});

test('malformed or absent show dates are refused', () => {
  const now = INSTANTS['during the show']!;
  const bad = (w: unknown): ShowWindowLookup => () => w as ShowWindow;
  const invalid = new Date('not a date');
  const cases: Record<string, unknown> = {
    'invalid end': { startDate: WINDOW.startDate, endDate: invalid },
    'invalid start': { startDate: invalid, endDate: WINDOW.endDate },
    'missing end': { startDate: WINDOW.startDate },
    'missing start': { endDate: WINDOW.endDate },
    'string dates': { startDate: '2027-09-23', endDate: '2027-09-26' },
    'numeric dates': { startDate: 1, endDate: 2 },
    'null dates': { startDate: null, endDate: null },
    'empty object': {},
    'start after end': { startDate: WINDOW.endDate, endDate: WINDOW.startDate },
  };
  for (const [label, w] of Object.entries(cases)) {
    assert.equal(can(MANAGER, 'view-admin-dashboard', now, bad(w)), false, label);
    assert.equal(can(DOOR, 'scan-checkin', now, bad(w)), false, label);
  }
});

test('an invalid clock fails closed', () => {
  assert.equal(can(MANAGER, 'view-admin-dashboard', new Date(Number.NaN)), false);
});

test('unknown role names contribute nothing', () => {
  const now = INSTANTS['during the show']!;
  for (const name of ['superuser', 'Manager', 'MANAGER', 'admin', '', 'door_staff']) {
    assert.deepEqual(capsAt(name, now), [], name);
  }
  const mixed = token({ [SHOW_ID]: ['superuser', 'door-staff'] });
  assert.equal(can(mixed, 'scan-checkin', now), true);
  assert.equal(can(mixed, 'view-admin-dashboard', now), false);
});

test('missing or malformed claims fail closed', () => {
  const now = INSTANTS['during the show']!;
  assert.equal(can(token(undefined), 'view-admin-dashboard', now), false);
  assert.equal(can(token(null), 'view-admin-dashboard', now), false);
  assert.equal(can(token({}), 'view-admin-dashboard', now), false);
  assert.equal(can(token({ [SHOW_ID]: [] }), 'view-admin-dashboard', now), false);
});

test('admin gate still comes first for show-scoped roles', () => {
  const now = INSTANTS['granted today, before the show']!;
  const roles = { [SHOW_ID]: ['manager'] };
  assert.equal(can(token(roles, { admin: false }), 'view-admin-dashboard', now), false);
  assert.equal(can(token(roles, { admin: 'true' }), 'view-admin-dashboard', now), false);
  assert.equal(can(token(roles, { email_verified: false }), 'view-admin-dashboard', now), false);
  assert.equal(can(token(roles, { email: 'other@example.org' }), 'view-admin-dashboard', now), false);
  assert.equal(hasCapability(null, SHOW_ID, 'view-admin-dashboard'), false);
  assert.equal(hasCapability(undefined, SHOW_ID, 'view-admin-dashboard'), false);
});

test('owner is unaffected at every instant, with or without a show window', () => {
  const instants = [...Object.values(INSTANTS), new Date('2030-01-01T00:00:00Z')];
  for (const now of instants) {
    for (const lk of [lookup, noShow]) {
      for (const cap of CAPABILITIES) assert.equal(can(OWNER, cap, now, lk), true, cap);
    }
  }
});

test('a manager grant on "*" does not become owner and still holds only the manager bundle', () => {
  const star = token({ '*': ['manager'] });
  const now = INSTANTS['during the show']!;
  assert.equal(can(star, 'manage-payment-settings', now), false);
  assert.equal(can(star, 'view-admin-dashboard', now), true);
});

// What each role may do is unchanged: pinned literals, identical at every instant in the window.
const MANAGER_CAPS: Capability[] = [
  'export-buyer-data',
  'issue-comp',
  'issue-refund',
  'lookup-booking-ref',
  'resend-ticket-email',
  'review-vendor-applications',
  'scan-checkin',
  'search-buyers',
  'view-admin-dashboard',
  'view-plant-entries',
];
const DOOR_CAPS: Capability[] = ['lookup-booking-ref', 'scan-checkin'];

test('manager capability set is exactly the pinned bundle at every honoured instant', () => {
  for (const now of Object.values(INSTANTS)) assert.deepEqual(capsAt('manager', now), MANAGER_CAPS);
  assert.deepEqual([...resolve(['manager'])].sort(), MANAGER_CAPS);
});

test('door-staff capability set is exactly the pinned bundle whenever it is open', () => {
  for (const now of Object.values(INSTANTS)) {
    assert.deepEqual(capsAt('door-staff', now, true), DOOR_CAPS);
  }
  assert.deepEqual(capsAt('door-staff', INSTANTS['during the show']!, false), DOOR_CAPS);
  assert.deepEqual([...resolve(['door-staff'])].sort(), DOOR_CAPS);
});

test('neither show-scoped role ever holds payment settings', () => {
  for (const now of Object.values(INSTANTS)) {
    assert.equal(can(MANAGER, 'manage-payment-settings', now), false);
    assert.equal(can(DOOR, 'manage-payment-settings', now), false);
  }
});

test('manage-checkin-testing is held by owner only, never by manager or door staff', () => {
  const now = INSTANTS['during the show']!;
  assert.equal(can(OWNER, 'manage-checkin-testing', now), true);
  assert.equal(can(OWNER, 'manage-checkin-testing', now, noShow), true);
  for (const v of [undefined, false, true]) {
    assert.equal(can(MANAGER, 'manage-checkin-testing', now, lookup, v), false);
    assert.equal(can(DOOR, 'manage-checkin-testing', now, lookup, v), false);
  }
  assert.equal(can(token({ '*': ['manager'] }), 'manage-checkin-testing', now), false);
  assert.equal(can(token(undefined), 'manage-checkin-testing', now), false);
  assert.ok(!resolve(['manager']).has('manage-checkin-testing'));
  assert.ok(!resolve(['door-staff']).has('manage-checkin-testing'));
  assert.ok(resolve(['owner']).has('manage-checkin-testing'));
});

test('check-in testing never substitutes for the admin gate', () => {
  const today = INSTANTS['granted today, before the show']!;
  const roles = { [SHOW_ID]: ['door-staff'] };
  assert.equal(can(token(roles, { admin: false }), 'scan-checkin', today, lookup, true), false);
  assert.equal(can(token(roles, { email_verified: false }), 'scan-checkin', today, lookup, true), false);
  assert.equal(can(token(roles, { email: 'other@example.org' }), 'scan-checkin', today, lookup, true), false);
  assert.equal(can(token(undefined), 'scan-checkin', today, lookup, true), false);
  assert.equal(hasCapability(null, SHOW_ID, 'scan-checkin', { checkinTestingOn: true }), false);
});

test('a non-array role list in the claim fails closed', () => {
  const now = INSTANTS['during the show']!;
  assert.equal(can(token({ [SHOW_ID]: 'manager' }), 'view-admin-dashboard', now), false);
  assert.equal(can(token({ '*': 'owner' }), 'view-admin-dashboard', now), false);
});

test('role names that collide with Object.prototype members contribute nothing and do not throw', () => {
  const now = INSTANTS['during the show']!;
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.deepEqual(capsAt(name, now, true), [], name);
  }
});

test('an invalid clock yields no show-scoped capability for any role, with testing on or off', () => {
  const badClocks: unknown[] = [new Date(Number.NaN), undefined, null, '2027-09-24', 1_800_000_000_000, {}];
  for (const bad of badClocks) {
    for (const flag of [undefined, false, true]) {
      for (const role of ['door-staff', 'manager', 'owner']) {
        for (const lk of [lookup, noShow]) {
          const caps = resolveRoleCapabilitiesForShow({ [SHOW_ID]: [role] }, SHOW_ID, {
            now: bad as Date, // test-only: deliberately invalid clock shapes
            lookupShowWindow: lk,
            ...(flag === undefined ? {} : { checkinTestingOn: flag }),
          });
          assert.deepEqual([...caps], [], `${String(bad)} ${role} ${String(flag)}`);
        }
      }
    }
  }
  assert.equal(can(DOOR, 'scan-checkin', new Date(Number.NaN), noShow, true), false);
});

test('an invalid clock does not affect a "*" owner grant', () => {
  assert.equal(can(OWNER, 'manage-payment-settings', new Date(Number.NaN)), true);
});

test('door staff with testing on gains nothing for a show id other than the granted one', () => {
  const today = INSTANTS['granted today, before the show']!;
  const caps = resolveRoleCapabilitiesForShow({ otherShow: ['door-staff'] }, SHOW_ID, {
    now: today,
    lookupShowWindow: lookup,
    checkinTestingOn: true,
  });
  assert.deepEqual([...caps], []);
  assert.equal(hasCapability(DOOR, 'otherShow', 'scan-checkin', { now: today, checkinTestingOn: true }), false);
});

test('manager with testing on gains nothing beyond its own rule or bundle', () => {
  for (const now of Object.values(INSTANTS)) {
    assert.deepEqual(capsAt('manager', now, true), MANAGER_CAPS);
  }
  assert.deepEqual(capsAt('manager', new Date('2027-10-04T10:00:00Z'), true), []);
  assert.deepEqual(capsAt('manager', INSTANTS['during the show']!, true), capsAt('manager', INSTANTS['during the show']!, false));
});

test('a mixed [manager, door-staff] grant judges each role by its own rule', () => {
  const both = { [SHOW_ID]: ['manager', 'door-staff'] };
  const caps = (now: Date, checkinTestingOn: boolean) =>
    [...resolveRoleCapabilitiesForShow(both, SHOW_ID, {
      now,
      lookupShowWindow: lookup,
      checkinTestingOn,
    })].sort();
  // After the grace period with testing on: door staff only, nothing from manager.
  const afterGrace = new Date(END_PLUS_7D.getTime() + 1);
  assert.deepEqual(caps(afterGrace, true), DOOR_CAPS);
  assert.equal(can(token(both), 'view-admin-dashboard', afterGrace, lookup, true), false);
  // Before the show with testing off: manager only (door staff is closed).
  const before = INSTANTS['granted today, before the show']!;
  assert.deepEqual(caps(before, false), MANAGER_CAPS);
  // Door-only bundle is a strict subset, so the gap is visible on a manager-only capability.
  assert.equal(can(token(both), 'view-admin-dashboard', before, lookup, false), true);
});

test('hasCapability with now omitted uses the current time (one place applies the default)', () => {
  const asManager = (cap: Capability) =>
    hasCapability(MANAGER, SHOW_ID, cap, { lookupShowWindow: lookup });
  mock.timers.enable({ apis: ['Date'], now: INSTANTS['during the show']!.getTime() });
  try {
    assert.equal(asManager('view-admin-dashboard'), true);
  } finally {
    mock.timers.reset();
  }
  mock.timers.enable({ apis: ['Date'], now: new Date('2027-10-04T10:00:00Z').getTime() });
  try {
    assert.equal(asManager('view-admin-dashboard'), false);
  } finally {
    mock.timers.reset();
  }
});

test('hasCapability with an invalid now (NaN date) is refused for manager, door staff, testing on', () => {
  const bad = new Date(Number.NaN);
  for (const tok of [MANAGER, DOOR]) {
    for (const flag of [undefined, false, true]) {
      assert.equal(
        hasCapability(tok, SHOW_ID, 'scan-checkin', {
          now: bad,
          lookupShowWindow: lookup,
          ...(flag === undefined ? {} : { checkinTestingOn: flag }),
        }),
        false,
      );
    }
  }
});

test('resolveRoleCapabilitiesForShow with now undefined or null yields no show-scoped capability', () => {
  for (const missing of [undefined, null]) {
    const caps = resolveRoleCapabilitiesForShow({ [SHOW_ID]: ['manager', 'door-staff'] }, SHOW_ID, {
      now: missing as unknown as Date, // test-only: deliberately missing clock
      lookupShowWindow: lookup,
      checkinTestingOn: true,
    });
    assert.deepEqual([...caps], []);
  }
});

test('a show-scoped owner follows the manager window and keeps the owner bundle', () => {
  const scoped = token({ [SHOW_ID]: ['owner'] });
  assert.equal(can(scoped, 'manage-checkin-testing', INSTANTS['granted today, before the show']!), true);
  assert.equal(can(scoped, 'manage-checkin-testing', END_PLUS_7D), true);
  assert.equal(can(scoped, 'manage-checkin-testing', new Date(END_PLUS_7D.getTime() + 1)), false);
  assert.equal(can(scoped, 'manage-checkin-testing', INSTANTS['during the show']!, noShow), false);
});
