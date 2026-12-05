// Phone clock handling (spec B7, R2). The phone decides with its own clock plus the last measured
// distance to the server's clock. Pure: every time is an argument.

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
