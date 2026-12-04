// The offline grant (spec B8): how long a phone may decide without a sync. The server states it
// in the manifest; the phone caps it again with the same rule so a wrong answer can never lengthen
// it. Rule: min(last sync + 12 h, 02:00 SAST the next day). Pure.

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const SAST_OFFSET_MS = 2 * MS_PER_HOUR;
const GRANT_MAX_MS = 12 * MS_PER_HOUR;
const GRANT_CUTOFF_SAST_HOUR = 2;

function startOfSastDayMs(nowMs: number): number {
  const shifted = nowMs + SAST_OFFSET_MS;
  return shifted - (((shifted % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) - SAST_OFFSET_MS;
}

/** First 02:00 SAST strictly after `serverNow`. */
export function nextGrantCutoffMs(serverNowMs: number): number {
  const today = startOfSastDayMs(serverNowMs) + GRANT_CUTOFF_SAST_HOUR * MS_PER_HOUR;
  return today > serverNowMs ? today : today + MS_PER_DAY;
}

/** The latest a grant issued at `serverNow` may run. */
export function grantCeilingMs(serverNowMs: number): number {
  return Math.min(serverNowMs + GRANT_MAX_MS, nextGrantCutoffMs(serverNowMs));
}

/** The grant the phone stores: what the server said, never later than the rule allows. */
export function capGrant(claimedMs: number, serverNowMs: number): number {
  return Math.min(claimedMs, grantCeilingMs(serverNowMs));
}
