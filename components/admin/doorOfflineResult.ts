import { DOOR_COPY } from '@/components/admin/doorStrings';
import type { CheckInResult } from '@/components/admin/DoorResultBanner';
import type { ScanOutcome } from '@/lib/door-offline/controller';
import type { OfflineScanResult } from '@/lib/door-offline/offline-scan';

// docs/rules/no-invention.md: every sentence below is already shipped (lib/checkin.ts and the
// existing banner). Where no approved wording exists the nearest shipped sentence is used and the
// gap is named; the designer and Brad replace them (spec B9).
const SHIPPED = {
  notFound: 'Ticket not found',
  testTicket: 'Test ticket — not valid for entry',
  unpaid: 'This ticket has not been paid for.',
  alreadyCheckedIn: 'Already checked in',
  notShowDay: 'The show is not open today.',
  wrongDay: 'This ticket has no valid selected day. Please contact the ticket desk.',
  network: 'Network error — try again',
} as const;

const REFUSAL_TEXT: Record<Extract<OfflineScanResult, { kind: 'refused' }>['code'], string> = {
  'not-on-device': DOOR_COPY.notOnList, // B11
  void: DOOR_COPY.refunded, // B12
  test_ticket: SHIPPED.testTicket,
  unpaid: SHIPPED.unpaid,
  'already-checked-in': SHIPPED.alreadyCheckedIn,
  not_show_day: SHIPPED.notShowDay,
  wrong_day: SHIPPED.wrongDay,
  'offline-expired': DOOR_COPY.offlineTimeUp, // B9
};

function offlineBanner(result: OfflineScanResult): CheckInResult {
  switch (result.kind) {
    case 'admitted':
      // G6: the banner shows the ticket type (its catalogue title when the list carries one) and
      // the day; no name and no reference exist offline.
      return {
        success: true,
        firstAdmission: result.firstAdmission,
        offline: { day: result.day },
        ...(result.test === true ? { test: true as const } : {}),
        ticket: { attendeeName: '', ticketType: result.ticketType, bookingRef: '' },
      };
    case 'refused':
      // An expired grant is the phone's problem, not the ticket's: the device card, not the red cross.
      return result.code === 'offline-expired'
        ? { success: false, error: REFUSAL_TEXT[result.code], offline: true, device: true }
        : { success: false, error: REFUSAL_TEXT[result.code], offline: true };
    case 'cannot-decide':
      // G7/G12: the phone cannot know; it says so and sends the visitor to another phone.
      return { success: false, error: DOOR_COPY.cannotCheck, offline: true, device: true };
    case 'storage-failed':
      // A failed local write is never an admission (B10).
      return { success: false, error: DOOR_COPY.scanNotSaved, offline: true, device: true };
  }
}

/** What the existing banner shows for one scan, online or offline. */
export function bannerResultFor(outcome: ScanOutcome): CheckInResult {
  if (outcome.via === 'offline') return offlineBanner(outcome.result);
  // G14: no approved wording for "sign in again" or "server busy, scan again"; the scan was not
  // decided, so it shows the shipped network text and nothing was admitted or queued.
  if (outcome.via === 'none') return { success: false, error: SHIPPED.network };
  // The online answer is the check-in route's own JSON, shown exactly as before this feature.
  return outcome.body as CheckInResult; // route contract: { success, ... } (app/api/admin/checkin)
}
