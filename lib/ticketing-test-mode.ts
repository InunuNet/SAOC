// lib/ticketing-test-mode.ts
// Mission committee-testing F1 -- the single switch that stamps tickets issued while payments are
// not live (issuedInTestMode) and drives the door guard. Client-safe: imports nothing and reads no
// env. No visible wording hangs off it any more (live-beta-split F2). Going live is a reviewed
// code change: flip the constant below, together with the payment adapters (lib/payments/**).
const TICKETING_PAYMENTS_LIVE = false;

export function isTicketingTestMode(): boolean {
  return !TICKETING_PAYMENTS_LIVE;
}
