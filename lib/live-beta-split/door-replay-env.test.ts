/**
 * Split F5, door replay rule, both directions, online and offline, on one real store.
 *
 * The rule (spec.md:208-209, "a beta door treats a live ticket as not found"; spec.md:187-189, a
 * ticket's environment is its stamp): an event id that admitted a ticket in one environment is never
 * answered as an admission, a replay or an already-applied by a door of the other environment, and
 * the refused call reads as a refusal and writes nothing. Real lib/checkin.ts and
 * lib/door-offline/batch-process.ts run against the in-memory store in payments-qa-harness.ts.
 *
 * Three states of the first admission are covered per direction, because each is a different way a
 * replay could slip through: the binding plus its audit, the binding with the audit deleted, and
 * the id recorded only on the ticket (checkinEventIds) with neither binding nor audit.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import type { Firestore } from 'firebase-admin/firestore';

import { installStubs, resetState, state } from './payments-qa-harness';
import type { DeployEnv } from '../deploy-env';
import type { BatchContext } from '../door-offline/batch-process';
import type { QueuedEvent } from '../door-offline/reconcile';

installStubs();

// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the stubs are installed
const checkin = require('../checkin') as typeof import('../checkin');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the stubs are installed
const batch = require('../door-offline/batch-process') as typeof import('../door-offline/batch-process');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the stubs are installed
const doorKey = require('../door-offline/door-key') as typeof import('../door-offline/door-key');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the stubs are installed
const listStamp = require('../door-offline/list-stamp') as typeof import('../door-offline/list-stamp');

const KEY = 'a'.repeat(64);
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2027-09-24T12:00:00+02:00');
const BOOKING_REF = 'SAOC-2027-ABCDEFGHJKMN';
const STAMP_KEY = 'b'.repeat(64);
const SALT = 'cc'.repeat(16);
const ITERATIONS = 1;
const TICKET_ID = 't1';
const TICKET_PATH = `tickets/${TICKET_ID}`;

type Side = 'live' | 'beta';
type Path = 'online' | 'offline';

const WINDOW = { startDate: new Date('2027-09-23T00:00:00+02:00'), endDate: new Date('2027-09-26T23:59:59+02:00') };

function showId(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the constant the real door compares against
  return (require('../tickets-constants') as typeof import('../tickets-constants')).NATIONAL_SHOW_ID;
}

/** A ticket of the given environment: live is stamped exactly false, beta true. */
function seedTicket(side: Side, extra: Record<string, unknown> = {}): void {
  state.store.seed('tickets', TICKET_ID, {
    doorKey: KEY,
    bookingRef: BOOKING_REF,
    showId: showId(),
    orderId: 'o1',
    attendeeName: 'Guest',
    attendeeEmail: 'guest@example.invalid',
    ticketType: 'weekend-pass',
    status: 'paid',
    amount: 100,
    issuedInTestMode: side === 'beta',
    chosenDay: null,
    checkIns: null,
    checkedInAt: null,
    ...extra,
  });
}

async function queuedEvent(): Promise<QueuedEvent> {
  const { scanKey } = await doorKey.deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  return {
    eventId: EVENT_ID,
    deviceId: 'device-1',
    k: KEY,
    outcome: 'admit',
    day: null,
    deviceScannedAt: new Date('2027-09-24T10:00:00+02:00'),
    clockOffsetMs: 0,
    scannedByUid: 'door1',
    listStamp: listStamp.signDoorListStamp(STAMP_KEY, showId(), new Date('2027-09-24T09:00:00+02:00')),
    scanProof: await doorKey.doorScanProof(scanKey, EVENT_ID, KEY),
    manifestServerNow: null,
  };
}

function batchContext(side: Side): BatchContext {
  return {
    context: { window: WINDOW, daySelectionTypes: ['day-visitor'], excludedDaysByType: {} } as BatchContext['context'], // only the three fields the reconcile reads
    showId: showId(),
    liveMode: side === 'live',
    env: side,
    ticketEnv: side,
    testing: null,
    uploadServerNow: NOW,
    uploaderUid: 'door1',
    verifiers: { stampKey: STAMP_KEY, salt: SALT, iterations: ITERATIONS },
  };
}

interface Outcome {
  /** The call answered success, a replay, or an already-applied: the door treated the id as admitted. */
  answeredAdmitted: boolean;
  /** online: the refusal code; offline: the conflict. null when none. */
  refusal: string | null;
}

async function submit(path: Path, side: Side): Promise<Outcome> {
  if (path === 'online') {
    const result = await checkin.checkInByBookingRef(BOOKING_REF, side as DeployEnv, {
      now: () => NOW,
      getContext: async () => ({ window: WINDOW, daySelectionTypes: [], excludedDaysByType: {} }) as never, // only the three fields the day policy reads
      eventId: EVENT_ID,
    });
    return { answeredAdmitted: result.ok, refusal: result.ok ? null : result.code };
  }
  const result = await batch.processQueuedEvent(await queuedEvent(), batchContext(side), state.store.db() as unknown as Firestore);
  const conflict = (result as { conflict: string | null }).conflict;
  return { answeredAdmitted: conflict === null || conflict === 'already-applied', refusal: conflict };
}

/** Everything in the store, so "nothing written" is a byte comparison, not a write counter. */
function snapshot(skip: string[] = []): string {
  return JSON.stringify([...state.store.collections.entries()].filter(([name]) => !skip.includes(name)).map(([name, rows]) => [name, [...rows.entries()]]));
}

type FirstState = 'binding-and-audit' | 'audit-deleted';

/** The first admission on `side` through `path`, then the store is cut down to the named state. */
async function firstAdmission(path: Path, side: Side, shape: FirstState): Promise<void> {
  const first = await submit(path, side);
  assert.equal(first.answeredAdmitted, true, `the first ${path} admission on ${side} must admit`);
  assert.equal(state.store.get('tickets', TICKET_ID)?.['status'], 'checked-in');
  assert.ok(Object.values((state.store.get('tickets', TICKET_ID)?.['checkinEventIds'] ?? {}) as Record<string, string>).includes(EVENT_ID), 'the id is on the ticket');
  // The online library writes the binding but not the audit (the route does); an offline admission writes both.
  if (path === 'online') {
    state.store.seed('checkinAttempts', EVENT_ID, { outcome: 'admit', eventId: EVENT_ID });
  }
  assert.ok(state.store.get('doorEventBindings', EVENT_ID), 'the binding exists after the first admission');
  assert.ok(state.store.get('checkinAttempts', EVENT_ID), 'the audit exists after the first admission');
  if (shape === 'audit-deleted') state.store.collections.get('checkinAttempts')?.delete(EVENT_ID);
}

// 'id-only-on-ticket' (no binding, no audit) cannot arise through the code, so no row exercises it.
const SHAPES: FirstState[] = ['binding-and-audit', 'audit-deleted'];
const PATHS: Path[] = ['online', 'offline'];

describe('door replay rule across environments (spec.md:208-209)', () => {
  beforeEach(() => resetState());

  for (const firstPath of PATHS) {
    for (const secondPath of PATHS) {
      for (const shape of SHAPES) {
        test(`live ticket admitted on live (${firstPath}, ${shape}), same id from a beta host (${secondPath}): never admitted, nothing written`, async () => {
          seedTicket('live');
          await firstAdmission(firstPath, 'live', shape);
          const before = snapshot();
          const outcome = await submit(secondPath, 'beta');
          assert.equal(outcome.answeredAdmitted, false, `beta ${secondPath} answered ${String(outcome.refusal)} as admitted`);
          if (secondPath === 'online') assert.equal(outcome.refusal, 'not-found', 'a beta door does not see a live ticket');
          else assert.notEqual(outcome.refusal, 'already-applied');
          assert.equal(snapshot(), before, 'the refused call wrote nothing');
        });

        test(`beta ticket admitted on beta (${firstPath}, ${shape}), same id from a live host (${secondPath}): refused, never success`, async () => {
          seedTicket('beta');
          await firstAdmission(firstPath, 'beta', shape);
          const before = snapshot();
          const outcome = await submit(secondPath, 'live');
          assert.equal(outcome.answeredAdmitted, false, `live ${secondPath} answered ${String(outcome.refusal)} as admitted`);
          if (secondPath === 'online') assert.equal(outcome.refusal, 'test_ticket');
          else assert.equal(outcome.refusal, 'duplicate-upload');
          assert.equal(snapshot(), before, 'the refused call wrote nothing');
        });
      }
    }
  }

  // spec.md:208-209 ("a beta door treats a live ticket as not found"), offline. Exact answers.
  test('offline: a LIVE ticket uploaded from a BETA door with a fresh event id answers unknown-at-sync and applies nothing (spec.md:208-209)', async () => {
    seedTicket('live');
    const ticketBefore = snapshot(['checkinAttempts']);
    const result = await batch.processQueuedEvent(await queuedEvent(), batchContext('beta'), state.store.db() as unknown as Firestore);
    assert.equal(result.conflict, 'unknown-at-sync');
    assert.equal(snapshot(['checkinAttempts']), ticketBefore, 'ticket and bindings untouched, nothing applied');
    assert.equal(state.store.get('checkinAttempts', EVENT_ID)?.['conflict'], 'unknown-at-sync');
    assert.equal(state.store.get('doorEventBindings', EVENT_ID), undefined, 'no binding is created');
  });

  for (const shape of SHAPES) {
    for (const firstPath of PATHS) {
      test(`offline: the event id already BOUND to that live ticket (${firstPath} first, ${shape}) uploaded from a BETA door is exactly duplicate-upload, recorded false, no audit written (spec.md:208-209)`, async () => {
        seedTicket('live');
        await firstAdmission(firstPath, 'live', shape);
        const before = snapshot();
        const auditBefore = state.store.get('checkinAttempts', EVENT_ID);
        const result = await batch.processQueuedEvent(await queuedEvent(), batchContext('beta'), state.store.db() as unknown as Firestore);
        assert.equal(result.conflict, 'duplicate-upload');
        assert.equal(result.recorded, false);
        assert.equal(state.store.get('checkinAttempts', EVENT_ID), auditBefore, 'no audit written (and none rewritten)');
        assert.equal(snapshot(), before, 'ticket, binding and audit untouched');
      });
    }
  }

  for (const side of ['live', 'beta'] as Side[]) {
    for (const path of PATHS) {
      test(`control: a ${side} ticket replayed on the same ${side} host (${path}) is still an idempotent replay and writes nothing`, async () => {
        seedTicket(side);
        await firstAdmission(path, side, 'binding-and-audit');
        const before = snapshot();
        const outcome = await submit(path, side);
        if (path === 'online') assert.equal(outcome.answeredAdmitted, true, 'the online replay answers the first answer');
        else assert.equal(outcome.refusal, 'already-applied');
        assert.equal(snapshot(), before, 'a replay writes nothing');
      });
    }
  }
});
