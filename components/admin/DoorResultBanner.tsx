import { DOOR_COPY } from '@/components/admin/doorStrings';
import { formatShowDay } from '@/lib/show-day-format';
import type { TicketType } from '@/types/index';

export type CheckInResult =
  | {
      success: true;
      /** Door-test admission (offline-door-checkin T3): set only by the test path. */
      test?: true;
      /** Admitted on this phone without the server (spec G6): no name or reference exists. */
      offline?: { day: string };
      firstAdmission: boolean;
      ticket: {
        attendeeName: string;
        ticketType: TicketType;
        bookingRef: string;
      };
    }
  | {
      success: false;
      error: string;
      offline?: true;
      /** This phone could not decide (grant expired, no answer, storage failed): not a bad ticket. */
      device?: true;
    };

// lib/checkin.ts's refusal copy for a repeat scan (server-only module, so mirrored here).
// A second scan of a used ticket is "already used", not "invalid": the door staff reads them
// differently.
export const ALREADY_CHECKED_IN_ERROR = 'Already checked in';

type BannerKind = 'valid' | 'already-used' | 'invalid' | 'device';

const BANNER_BASE = 'flex min-h-[72px] items-center gap-4 rounded-[2px] border-2 px-4 py-3';

// Every state carries an icon and text as well as colour, so none relies on colour alone.
const BANNER_STYLES: Record<BannerKind, string> = {
  valid: 'bg-primary text-white',
  'already-used': 'bg-accent text-primary-800',
  invalid: 'bg-error text-white',
  // A phone problem is not a refused ticket: the brass attention treatment, never the red cross.
  device: 'bg-accent text-primary-800',
};

const BANNER_BORDER: Record<BannerKind, string> = {
  valid: 'border-primary',
  'already-used': 'border-accent',
  invalid: 'border-error',
  device: 'border-accent',
};

// Door-test mark (designer finding B1, interim, existing tokens only): the dashed border takes a
// colour that contrasts with the fill instead of matching it. Only one border colour is emitted per
// banner, so stylesheet order never decides which one shows.
const BANNER_MARK_BORDER: Record<BannerKind, string> = {
  valid: 'border-dashed border-accent-soft',
  'already-used': 'border-dashed border-primary-800',
  invalid: 'border-dashed border-accent-soft',
  device: 'border-dashed border-primary-800',
};

const BANNER_ICONS: Record<BannerKind, string> = {
  valid: '✓',
  'already-used': '⚠',
  invalid: '✕',
  device: '⚠',
};

function bannerKind(result: CheckInResult): BannerKind {
  if (result.success) return 'valid';
  if (result.device === true) return 'device';
  return result.error === ALREADY_CHECKED_IN_ERROR ? 'already-used' : 'invalid';
}

interface DoorResultBannerProps {
  result: CheckInResult;
  /** Catalogue titles by ticket type slug; a slug without one is shown as it is. */
  typeTitles?: Record<string, string>;
}

// In-flow result under the camera, at least 72px tall so it is readable at arm's length.
// Valid: primary, ✓, the attendee's name. Already used: brass, a warning icon. Invalid: error
// red, ✕, the refusal reason. The check-in API returns no first-check-in time, so the
// already-used state names the refusal only.
export function DoorResultBanner({ result, typeTitles }: DoorResultBannerProps) {
  const kind = bannerKind(result);
  const typeTitle = result.success ? (typeTitles?.[result.ticket.ticketType] ?? result.ticket.ticketType) : '';

  return (
    <div
      role={kind === 'valid' ? 'status' : 'alert'}
      // W6 gap (spec T4): the test mark is wordless, a dashed border; the TEST- reference below
      // is the existing text. The dashed border means a test ticket and nothing else: an offline
      // decision is shown by the status strip, never by the card.
      className={`${BANNER_BASE} ${BANNER_STYLES[kind]} ${
        result.success && result.test ? BANNER_MARK_BORDER[kind] : BANNER_BORDER[kind]
      }`}
    >
      <span className="w-8 shrink-0 text-center text-[32px] leading-none" aria-hidden="true">
        {BANNER_ICONS[kind]}
      </span>
      {result.success ? (
        <div className="min-w-0">
          {result.test ? (
            <p className="break-words font-sans text-[14px] font-bold tracking-[0.04em]">
              {DOOR_COPY.practiceAdmit}
            </p>
          ) : null}
          {result.offline ? (
            // G6: the ticket type title and the show day; the existing "Checked in" words, no name,
            // no reference (spec B2: none of them exist on the phone).
            <>
              <p className="break-words font-sans text-[18px] font-bold leading-tight">
                {typeTitle}
              </p>
              <p className="mt-0.5 break-words font-mono text-[13px] tracking-[0.04em]">
                Checked in · {formatShowDay(result.offline.day)}
              </p>
            </>
          ) : (
            <>
              <p className="break-words font-sans text-[18px] font-bold leading-tight">
                {result.ticket.attendeeName}
              </p>
              <p className="mt-0.5 break-words font-mono text-[13px] tracking-[0.04em]">
                Checked in · {typeTitle} · {result.ticket.bookingRef}
              </p>
            </>
          )}
        </div>
      ) : (
        <div className="min-w-0">
          <p className="font-sans text-[18px] font-bold leading-tight">
            {kind === 'already-used' ? 'Already used' : 'Not checked in'}
          </p>
          <p className="mt-0.5 break-words font-sans text-[14px] font-medium">{result.error}</p>
        </div>
      )}
    </div>
  );
}
