/**
 * The ONE place the vendor-flow attempt limits are tuned. Brad, 30 Nov 2026: testing with
 * Lee-Ann kept locking them out for hours, so every vendor limit is now a short window that
 * clears itself -- never an escalating or hours-long lock. (The per-application daily cap below
 * is rolling; the durable per-IP hourly cap is a FIXED window: the count resets at the
 * window boundary, so a burst straddling a boundary can briefly total up to twice the cap.)
 * Change the numbers below to retune; every limiter in the vendor flow reads them.
 *
 *   - Registration-code verification: failures only (a correct code never counts), per
 *     application (Firestore), per IP in a short in-memory window, and per IP in the durable
 *     hourly cap (Firestore; past it the vendor is told to wait an hour).
 *   - Full registration submit and short application submit: every submit counts, per IP.
 *
 * The 4-digit code space is 10,000 values, so 10 failures per 15 minutes per application is
 * the floor to keep: raising either number weakens brute-force protection.
 */
export const VENDOR_LIMIT_MAX_ATTEMPTS = 10;

export const VENDOR_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Daily brute-force ceiling, per application (never per IP): at most this many failed codes in
 * any rolling 24 hours, on top of the 15-minute rule above. Normal testing never reaches it;
 * it exists because 10 per 15 minutes alone would allow about 960 guesses a day against a
 * 4-digit code (Brad, 30 Nov 2026). Once reached, guesses are refused and write nothing until
 * the oldest failure leaves the window.
 */
export const VENDOR_DAILY_MAX_FAILURES = 30;

export const VENDOR_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Hourly cap on failed codes per IP across ALL applications, in the durable (cross-instance)
 * limiter. Stops one address walking many applications; the per-application cap above stays.
 * A fixed one-hour window (not rolling), not a day, so a shared connection (a show venue's wifi) is never locked out
 * for longer than an hour, in line with the note at the top of this file.
 */
export const VENDOR_IP_HOURLY_MAX_FAILURES = 20;

export const VENDOR_IP_WINDOW_MS = 60 * 60 * 1000; // 1 hour

/**
 * The short vendor application route (/api/vendors/apply) sends an admin email on every
 * accepted submit, so it keeps an hourly per-IP cap rather than the 15-minute rule: 10 per hour
 * is enough for plus-address testing and limits an email flood.
 */
export const VENDOR_APPLY_MAX_ATTEMPTS = 10;

export const VENDOR_APPLY_WINDOW_MS = 60 * 60 * 1000; // 1 hour
