/**
 * The ONE place the vendor-flow attempt limits are tuned. Brad, 30 Nov 2026: testing with
 * Lee-Ann kept locking them out for hours, so every vendor limit is now a short rolling window
 * that clears itself -- never an escalating or hours-long lock. Change the two numbers below
 * to retune; every limiter in the vendor flow reads them.
 *
 *   - Registration-code verification: failures only (a correct code never counts), per
 *     application (Firestore) and per IP (in-memory).
 *   - Full registration submit and short application submit: every submit counts, per IP.
 *
 * The 4-digit code space is 10,000 values, so 10 failures per 15 minutes per application is
 * the floor to keep: raising either number weakens brute-force protection.
 */
export const VENDOR_LIMIT_MAX_ATTEMPTS = 10;

export const VENDOR_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
