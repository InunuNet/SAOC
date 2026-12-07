// Shared between server (app/(nos)/tickets/page.tsx, checkout route) and client
// (TicketPurchaseForm) code — kept free of firebase-admin/Sanity imports so it is safe
// to pull into a 'use client' bundle. Matches the pinned nationalShow singleton _id
// (sanity/structure.ts): the document's own _id equals its schema type name.
export const NATIONAL_SHOW_ID = 'nationalShow';

/** How long an unpaid reservation holds its seat. Must comfortably exceed the time a
 *  buyer needs at PayFast; 30 minutes is ~10x the observed sandbox round-trip. */
export const RESERVATION_TTL_MINUTES = 30;

/**
 * Resource-exhaustion ceiling on the number of distinct line items a single checkout
 * request may carry — NOT the council's 5-tickets-per-booking business rule (that is
 * mission F6/Stage 4's job, unrelated). Lives here, not in
 * app/api/tickets/checkout/route.ts, so both the server (which enforces it) and any
 * client code (which pre-checks it for UX only) import the SAME symbol — see
 * contracts/golden/ticketing-line-item-cap-drift-guard/README.md.
 */
export const MAX_LINE_ITEMS = 20;

/**
 * Most seats one actor may hold unpaid at once (security audit F1 stop-gap). An "actor" is
 * either the checkout limiter's IP key or the normalised buyer email; the cap applies to each
 * separately. Counted over unexpired `reserved` positions inside the reservation transaction.
 * Paid orders never count. Sized so a real buyer (20 seats per checkout, two attempts) is
 * unaffected while one script cannot sell out the 200-seat VIP or 500-seat early-bird pools.
 */
export const HELD_SEAT_CAP_PER_ACTOR = 40;

/**
 * The per-buyer live-hold count pages through the actor's unexpired `reserved` holds, filtering dead
 * (cancelled / failed / abandoned) ones in memory. A page is BUYER_HOLD_SCAN_PAGE documents; the scan
 * stops as soon as the live count passes the cap, and reads at most BUYER_HOLD_SCAN_MAX_PAGES pages.
 * Reaching that ceiling with more pages still to read fails closed (cap refusal): holds expire
 * within the TTL, and it bounds the reads one checkout can cost.
 */
export const BUYER_HOLD_SCAN_PAGE = 200;
export const BUYER_HOLD_SCAN_MAX_PAGES = 5;
