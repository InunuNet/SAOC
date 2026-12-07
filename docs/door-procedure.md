# Door procedure: the offline scanner

This is for the person who runs the door and the person who supports them. It says what the door
page shows, what it does when the phone loses its connection, and what the staff do about it.
Spec: `.agent/memory/project/specs/offline-door-checkin/spec.md` (B2, B5, B8, B10). Door wording
B1 to B15 was approved on 2026-12-06 and lives in `components/admin/doorStrings.ts`; this page
quotes it. Nothing here is a design of the engine: see "How it works" for where the truth is.

## Before the doors open

1. Sign in on the door phone in ONE place only: Safari, or the home-screen app, not both. On iOS
   they keep separate storage, so each one must be opened online once.
2. Open the door page while online. Wait until the strip stops showing a problem line. While the
   list is still downloading the strip reads "Ticket list not ready. Stay online until it
   downloads." (`doorStrings.ts:10,65,70`). A "Last synced" time can appear before the whole list
   is in (`DoorStatusStrip.tsx:74`), so the time alone does not mean the phone is ready.
3. Do not use a private tab. If the browser will not keep data the strip reads "This browser
   won't keep scans. Use the home-screen app, not a private tab." (`doorStrings.ts:13,76`).
4. Keep the phone charged and the screen awake; the page asks for a screen wake lock
   (`DoorScannerClient.tsx:150-156`).
5. iOS Safari may remove site data after seven days without use: open the door page the day
   before. Test both Safari and the home-screen app on real phones in the dry run.

## The status strip

The strip at the top of the door page (`components/admin/DoorStatusStrip.tsx`) shows:

- The mode: "Online", or "Offline: checking from this phone's list" (`doorStrings.ts:7-8`).
  Offline also gives the strip a dashed border (`DoorStatusStrip.tsx:62`). A dashed border on a
  RESULT card means a test ticket, not offline.
- "Last synced <time>" once a list has been pulled (`DoorStatusStrip.tsx:74`), and "<n> scans
  waiting to send" (`doorStrings.ts:26`).
- One problem line, the first that applies in this order (`doorStrings.ts:57-78`):
  1. "Sign in again: <n> scans not sent yet" (sign-in needed with scans queued);
  2. "This phone can't save scans. Use another phone." (storage failure);
  3. "Offline checking is off. Sign in online to switch it back on." (offline checking off, or
     sign-in needed with nothing queued);
  4. "Ticket list not ready. Stay online until it downloads." (no list, another account's list, a
     list past its grant, or the account not yet confirmed);
  5. "Phone clock is wrong. Set date and time to automatic.";
  6. "Ticket list not ready. Stay online until it downloads." (the list is still downloading);
  7. a list that is not current: online the same "Ticket list not ready..." line, offline "Ticket
     list is out of date. Get signal soon.";
  8. "This browser won't keep scans. Use the home-screen app, not a private tab.";
  9. "Ticket list not ready. Stay online until it downloads." (worker or stored page not ready).

## During the show

- Online, a scan goes to the server first (5 second limit, `controller.ts:24`) and the answer is
  the server's own banner. One exception: a ticket this same phone has already queued as admitted
  for today is answered "Already checked in" on the phone at once (`controller.ts:329-333`).
- If the server does not answer in time or fails, the phone decides from its own list
  (`controller.ts:423,442-443`). An offline ADMISSION shows the ticket type and the show day,
  never a name (`DoorResultBanner.tsx:109-119`); a refusal shows the heading "Not checked in"
  (no full stop) and its own line, with no type and no day; "Already checked in" uses the heading
  "Already used" (`DoorResultBanner.tsx:30,69-73,132-136`).
- The offline refusal lines (`doorOfflineResult.ts:20-27`):
  - unknown ticket on a complete list: "Not on this phone's list. It may be a new ticket: send
    them to the ticket desk.";
  - refunded: "This ticket was refunded and is no longer valid.";
  - a second scan on the same phone: "Already checked in";
  - the existing door lines for a test ticket, an unpaid ticket, a day that is not a show day
    and a ticket with no valid selected day.
- A ticket admitted offline is refused on a second scan on the same phone straight away. Another
  phone learns of it only after it syncs.
- When the phone cannot know, it says "This phone can't check tickets right now. Use another
  phone." (`doorStrings.ts:20`, `doorOfflineResult.ts:47-49`). It does not admit and does not
  refuse. Never admit the visitor on this answer, and do not check the ticket "by hand": nothing
  outside the scanner can tell paid, void or already-checked-in. Typing the booking reference
  on the same phone goes down the same path and gives the same answer
  (`DoorScannerClient.tsx:184-194,301-305`). Send the visitor to another phone that is online
  or has a ready list. If no phone can decide, hold the visitor and call the door lead. This
  happens when there is no list or the list
  belongs to another account, offline checking is off, the list is for another day, the ticket is
  missing from a list that is still downloading, the phone clock is far behind, or the browser
  cannot work out the ticket's key (`offline-scan.ts:39,62-68,90-92`, `scan-plan.ts:15,81`,
  `controller.ts:356`). It shows the heading "Not checked in" plus that line, and the strip may
  also show the clock line.
- When the grant has run out the phone shows the device card "Offline time is up. Get signal and
  sign in again." (`doorStrings.ts:14`, `doorOfflineResult.ts:44-45`). The ticket itself was not
  judged.
- When the phone cannot read or write its storage, the scan is "storage failed", not cannot-decide:
  the device card says "Not saved. This visitor is not checked in. Use another phone." and nothing
  was admitted (`offline-scan.ts:75-79,93-97`, `doorStrings.ts:15`, `doorOfflineResult.ts:50-52`).
- When the server asks to sign in again (401, or a 403 that is not about the ticket), the page goes
  to the sign-in screen and shows no banner (`controller.ts:421,425-429`,
  `DoorScannerClient.tsx:188-191`).
- When the server is busy (429, or a bare 4xx, or a 4xx it cannot read), the scan is not decided
  and the banner shows "Network error — try again" (`doorOfflineResult.ts:16,59-61`,
  `controller.ts:422,435,439`). Scan again. Nothing was admitted or queued.

## The grant

An offline list may decide for at most 12 hours after the last sync, never past the first 02:00
SAST after that sync (`lib/door-offline/grant.ts:3-24`), and never past the end (midnight SAST)
of the list's own day (`sync.ts:35,152`). After that every offline scan is refused with "Offline
time is up. Get signal and sign in again." until the phone is online and signed in and has synced.

## What the phone keeps

A salt, slow one-way keys, ticket types, days, statuses, the staff account id, and the queue of
unsent scans. Never a booking reference, name, e-mail or phone (spec B2;
`DoorResultBanner.tsx:110-111`). A lost phone therefore holds no personal data. Close its session
with the existing admin revoke script; an offline phone stops deciding at the end of its grant
either way.

## The queue of unsent scans

- Every offline decision is written to the phone before the screen says "Checked in"
  (`offline-scan.ts:1-5`).
- A scan leaves the queue only after the server names its event id in its answer
  (`sync.ts:315-367`). A dropped connection does not lose a scan.
- Signing out removes the ticket list but NOT the queue (`useAdminSignOut.ts:11-15`). The queue is
  sent after the next sign-in. Do not clear the browser's site data while scans are queued.
- Warning before signing out with scans queued (G8) is not built.

## Signing out

Signing out stops the sync, removes the ticket list (one retry) and then the stored door page
from the phone (`sign-out.ts:30-44`, `useAdminSignOut.ts:65-66`). The unsent queue stays. Opening
the login page also removes the list and the stored page, and tells every other open door tab to
stop (`app/admin/login/page.tsx:123-130`).

A 401 or a 403 that is not about a ticket, during a scan, an upload or a background list pull,
is lighter than that: the phone stops syncing, marks itself signed out and removes the list once,
without a retry. It does not remove the stored door page and does not tell other tabs
(`controller.ts:195-214`). Scans still go to the server. A scan that gets such an answer also
sends the page to the sign-in screen (`DoorScannerClient.tsx:188-191`). A phone that cannot
remove its list reads as having none, and the next door page start removes it again
(`controller.ts:172-179`).

## Open gaps (no approved wording or visual, spec B9)

Each is marked `G<n>` in the code. G4 (readiness, `lib/door-offline/readiness.ts:1-4`): the
strip's problem line covers each missing piece, but there is no single "ready for offline" mark;
the `data-door-ready*` attributes on the strip give each answer. G6 (`DoorResultBanner.tsx:110`): an offline admission uses the existing "Checked in" words.
G7 and G12 (`doorOfflineResult.ts:47-49`): cannot-decide shows "Not checked in" and its line. G8: no warning before signing out with queued scans
(`useAdminSignOut.ts:13-15`). G14: server-busy shows the shipped "Network error — try again"
(`doorOfflineResult.ts:16,59-61`), and a failed wipe has no wording of its own. G10 (a "work offline" switch) is not part of this
feature. G11 (the void action, `TicketVoidControl.tsx:11`, `TicketsTable.tsx:70`) has no approved
wording.

## How it works

This page is a procedure, not a design. The code and its tests are the source of truth:

- Offline engine: `lib/door-offline/*.ts` (controller, sync, offline-scan, scan-plan, decide,
  grant, store, readiness, door-shell) and their tests, `lib/door-offline/*.test.ts`.
- Door page and wording: `components/admin/DoorScannerClient.tsx`, `DoorStatusStrip.tsx`,
  `DoorResultBanner.tsx`, `doorStrings.ts`, `doorOfflineResult.ts`, `useAdminSignOut.ts`.
- Page survives a reload offline: `public/door-sw.js` (a hand-written service worker, production
  builds only) and `lib/door-offline/door-shell.ts`, with the tests in
  `contracts/checks/door-service-worker/door-sw.test.mjs`.
- Server routes: `/api/admin/door/manifest` (GET: downloads the ticket list the phone keeps;
  `sync.ts:10`), `/api/admin/door/offline-batch` (uploads every scan decided offline (admissions and refusals); `sync.ts:11`)
  and `/api/admin/checkin` (the online scan and manual entry, decided by the server). All three
  need a signed-in admin session with the `scan-checkin` capability.
