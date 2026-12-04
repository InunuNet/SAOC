// Phone clock handling (spec B7). The phone decides with its own clock plus the last measured
// distance to the server's clock. Pure: every time is an argument.

/** A wall clock that moves this much more (or less) than the monotonic clock was set by hand. */
export const CLOCK_JUMP_THRESHOLD_MS = 5 * 60 * 1000;
/** The batch route refuses an offset beyond a day, so the phone must not decide on such a clock. */
export const MAX_USABLE_CLOCK_OFFSET_MS = 24 * 60 * 60 * 1000;

/** Server time minus phone time, with the server's answer taken to be halfway through the call. */
export function measureClockOffsetMs(serverNowMs: number, requestStartMs: number, responseEndMs: number): number {
  return Math.round(serverNowMs - (requestStartMs + responseEndMs) / 2);
}

export function correctedNowMs(phoneNowMs: number, clockOffsetMs: number): number {
  return phoneNowMs + clockOffsetMs;
}

export function offsetIsUsable(clockOffsetMs: number): boolean {
  return Number.isFinite(clockOffsetMs) && Math.abs(clockOffsetMs) <= MAX_USABLE_CLOCK_OFFSET_MS;
}

/**
 * True when the wall clock advanced by a different amount than the monotonic clock between two
 * samples: someone changed the phone's time. Device sleep stops neither clock for long enough to
 * matter here; on iOS the behaviour of performance.now() across sleep still has to be confirmed on
 * real phones (spec B7), and a false alarm only shows the warning.
 */
export function clockJumped(wallDeltaMs: number, monotonicDeltaMs: number): boolean {
  return Math.abs(wallDeltaMs - monotonicDeltaMs) > CLOCK_JUMP_THRESHOLD_MS;
}
