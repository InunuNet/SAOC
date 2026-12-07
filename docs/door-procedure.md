# Door procedure: the offline scanner

This is for the person who runs the door and the person who supports them. It describes what the
door page does on a phone that loses its connection, and what the staff do about it. Spec:
`.agent/memory/project/specs/offline-door-checkin/spec.md` (B2, B5, B8, B10). Code:
`lib/door-offline/` and `components/admin/DoorScannerClient.tsx`.

Door wording B1 to B15 was approved on 2026-12-06 and lives in `components/admin/doorStrings.ts`;
this page quotes it. The remaining open gaps are listed at the end.

## Before the doors open

1. Sign in on the door phone in ONE place only: Safari, or the home-screen app, not both. On iOS
   they keep separate storage.
2. Open the door page while online and wait for the status strip to show a last-sync time. The
   time appears after the first list pull is applied, even when the list is still incomplete, so
   it does not prove the whole list is on the phone. The strip has no sentence for "list not
   complete yet" (gap G4); the signal is the attribute `data-door-ready-list-complete`, and a
   ticket missing from an incomplete list reads "This phone can't check tickets right now. Use
   another phone." Keep the page open online until the next sync completes the list.
3. Do not use a private tab. Its storage is deleted when the tab closes.
4. Keep the phone charged and the screen awake; the page requests a screen wake lock.

## During the show

- Online, a scan goes to the server first (5 second limit) and the answer is the same as it
  always was. One exception: a ticket this same phone has already queued as admitted for today is
  answered "Already checked in" on the phone at once, without asking the server.
- If the server does not answer in time, the network fails, it answers 5xx or `infra-error`, or it
  answers with a page that is not a check-in answer (a Wi-Fi login page), the phone decides from
  its own list. A 429 or another 4xx without a decision stays online and decides nothing. An
  offline ADMISSION shows the ticket type and the show day, never a name; a refusal shows only
  its refusal line (no type, no day). Offline, the status strip gets a dashed border. A dashed
  border on the result card itself means a test ticket, not offline.
- Offline with a list, the first failed check is retried after 20 seconds, then every 2 minutes
  (a 429 or a pending upload wait can make it longer); with no list the wait starts at 2 minutes
  and doubles up to 30. Online it asks for
  changes every 2 minutes (30 an hour, half the 60-an-hour limit, so ten phones stay well inside
  the free daily database reads).
- A ticket admitted offline is refused on a second scan on the same phone straight away. Another
  phone learns of it only after it syncs.
- When the grant has run out (see "The grant") the phone refuses the scan with the device card
  "Offline time is up. Get signal and sign in again." Get signal and sign in again; the ticket
  itself was not judged.
- When the phone cannot know it says "This phone can't check tickets right now. Use another phone."
  and does not admit and does not refuse. Check the ticket by hand or online. The causes are: no
  list, or a list that belongs to a different account; offline checking switched off for the day;
  a list of another day whose grant has not yet run out; a ticket that is not on a list that is
  still downloading (incomplete); the phone clock more than 5 minutes behind the latest time it
  saved (the strip also shows the clock warning); the browser failing to work out the ticket's
  key, or stored times it cannot read; and a list that changed or was removed between the check
  and the write.
- A phone clock set forward past the grant is not a cannot-decide: it gives the expired-grant
  card above. A scan text that is not a booking reference is looked up like any other and reads
  "Not on this phone's list. It may be a new ticket: send them to the ticket desk." (on a complete
  list). A refunded ticket reads "This ticket was refunded and is no longer valid."

## What the phone keeps

A salt, slow one-way keys, ticket types, days, statuses, the staff account id, and the queue of
unsent scans (key, proof, time, staff id). Never a booking reference, name, e-mail or phone. A
lost phone therefore holds no personal data. Close its session with the existing admin revoke
script; an offline phone stops deciding at the end of its grant either way.

## The grant

An offline list may decide for at most 12 hours after the last sync, never past the first 02:00
SAST after that sync, and never past the end (midnight SAST) of the list's own day: a list for one
day does not decide for the next. After that every offline scan is refused with "Offline time is up. Get signal and sign in again." until the phone signs in online and
syncs. The list stays on the phone. It is removed only by a 401 or 403 from the server, by signing out,
by opening the login page (which also tells every other open door tab to stop), and at page start
when the signed-out marker is set or the list belongs to another account.

## The queue of unsent scans

- Every offline decision is written to the phone before the screen says "Checked in". If the
  write fails (full storage, browser cleared it) the device card says "Not saved. This
  visitor is not checked in. Use another phone." and nothing was admitted.
- Scans leave the phone in batches of 200, oldest first, and a scan is deleted only after the
  server names its event id in its answer. A dropped connection never loses a scan.
- Signing out removes the ticket list but NOT the queue. The queue is sent after the next
  sign-in. Do not clear the browser's site data while scans are queued.
- If the server limits uploads (429) the phone waits for the time the server gives, and no scan
  or probe brings the next request earlier than a pending wait or backoff.
- A queued scan is deleted only when the server's answer for its id is a decided outcome (an
  applied admission or one of the listed conflicts). An answer with an unknown status leaves the
  scan queued.
- If the browser cannot open its database the page scans online only, as before this feature.

## Storage

The list is about 150 bytes a ticket, under 1 MB for 5,000 tickets. The page asks the browser to
keep the data (`navigator.storage.persist()`). iOS Safari may remove site data after seven days
without use: open the door page the day before. The dry run must test both Safari and the
home-screen app on real phones.

## Clock

The phone adds the distance to the server clock measured at each sync. It saves the latest time
it has seen (`lastSeenMs`) in two places only: when a list pull succeeds (the saved time becomes the
server's own time) and when an offline admission is recorded (the later of the saved time and the
scan's time). An empty but successful delta still applies the list's metadata and saves `lastSeenMs`. A refused
scan and a failed round save nothing. An offline scan whose time is more than
five minutes behind that saved time is not decided: the phone shows the clock warning and says it
cannot decide, so setting the clock back cannot reopen a finished day or an expired grant. The
five minutes are a tolerance for small clock corrections, not a promise that time never moves back
by a few minutes. A good sync sets the saved time to the server's own time. A clock more than 24
hours off the server is treated as a failed sync and waits the normal backoff.

## One scan, one decision

Checking a ticket and writing the admission happen in one database transaction that re-reads the
ticket and the list. Two scans of one ticket (two tabs, a double tap) admit once. A void or a
new list that arrived between the check and the write wins: the scan is decided again, never
written from the old read. Every admission (offline or online) also writes a durable mark: the
lookup key and the day, in its own store, in the same transaction. A new list, a delta or an
upload acknowledgement never removes a mark. Marks are kept for seven days and are removed only
when a full list is applied; a delta or an acknowledgement never removes one. A salt or iterations change keeps the marks: the previous parameters are kept with them
until the end of that list's day, so the old keys still refuse a second admission. Every offline decision reads the marks, and
a ticket this phone queued as admitted today is answered "Already checked in" on the phone
without asking the server. If an online admission cannot write its mark (full storage), the
storage failure shows and the mark is not written: nothing is held in memory or retried.

## When the server answers

For a scan, the answer is read in this order (`controller.ts` scanOnline): a 401 asks to sign in;
a 429 is "busy" (stays online, nothing decided, the body is not read); a 5xx, a network error or
a timeout is decided on the phone with the same event id; then a 403 that is not a ticket code
signs out; then an `infra-error` body at any other status is decided on the phone; an unreadable
or non-check-in body decides on the phone at 2xx and is "busy" at 4xx. A 401 or 403, from
a scan, an upload or a list pull alike, runs one sign-out path (a 403 from a scan that carries its
own ticket code, such as `wrong_day` or `test_ticket`, is the door's answer about that ticket and
does not sign the phone out): requests in flight are aborted, the
phone is marked signed out, and the list is removed (the queue stays). While the mark is set no
offline decision is made and no list is written; only a successful signed-in list pull lifts it,
never a page load or an upload. The phone then asks to sign in. If the page start finds a list left
by a failed sign-out wipe (or one from another account) it removes it again; the storage failure
shows only if that second removal throws. With the store
unusable the phone scans online only. A 429 or any other answer without a decision stays online and decides
nothing (G14: it shows the shipped network text). A delta whose salt or iterations differ from the
stored list discards the list (never the queue) and fetches a full list at once.

## Signing out

Signing out stops the sync, marks the phone signed out (so a pull in flight cannot refill the
list), removes the list and retries the removal once. The database itself is never deleted: the queue,
the marks, the key parameters and the device id stay on the phone. A failed wipe keeps the signed-out
mark, so the list reads as absent, and is logged without data (G14).

## The page survives a reload offline (F8)

A hand-written service worker, `public/door-sw.js`, lets `/admin/door` reload, and survive a tab
kill, with no network. No dependency, no env var, no header change.

- **Scope.** Registered at `/admin/door` (no trailing slash: a slash scope would not cover the page
  itself) from the script at the site root, in production builds only. It handles only requests
  from the door page: the door page itself (exactly `/admin/door`, no query; `/admin/door/` is not
  handled) and `GET /_next/static/*`. It never handles the public site, tickets, checkout, payment returns or
  any other admin page.
- **The network wins when it answers.** The stored page is served only when the request itself
  fails (offline, 3 s timeout) or the answer is a gateway error or a page that is not the door
  page (a Wi-Fi sign-in screen). A redirect to the login page, or a 401 or 403, that
  answers within 3 s purges the stored page (below) and the answer goes to the browser. A redirect
  to anywhere else is not the door page: with a stored page the worker answers with it, and the
  page's own auth check then routes the visitor; with no stored page the browser gets the failure.
  The same holds when any answer, including a redirect to login, comes after the 3 s mark: the
  stored page is served at once, the late answer is never dropped, and a late 401, 403 or redirect
  to the login page still purges (judged by where the redirect points, before the target's own
  status); a late door page refreshes the store. The worker also answers with the stored page on a
  gateway error or a page that is not the door page.
- **Only the marked page is stored.** The signed-in door page carries `data-door-page="signed-in"`
  (`components/admin/DoorScannerClient.tsx`). A response is stored only when it is status 200, not
  redirected, at exactly `/admin/door`, HTML, cookie-free and carries that marker. A login page,
  unauthorized page or error boundary never does.
- **A purge takes effect at once.** The epoch is written first; every reader (the page, the files,
  the readiness check) ignores a cache completed before it, so a stalled build holding the lock
  cannot keep a signed-out phone served. Sign-out waits for the cache deletion at most 2 s and ends
  the session regardless; the worker's next build or prune finishes the deletion. Every fetch in a
  build aborts after 10 s, and a build that sees the epoch change stops and releases the lock.
- **One lock.** Every build, refresh, prune and purge sweep runs under one exclusive Web Lock
  (`door-shell`), so two workers or a refresh and an install never write or delete the same
  cache together. Without the Locks API nothing is built or refreshed (the phone keeps no stored
  page); a purge still runs. The purge epoch is written before the sweep waits for the lock, so
  a running build stops at its next write.
- **Current build.** The stored build in use is the one last completed or re-validated: a
  rollback to a build still kept renews that cache's stamp, so it stays current and is not pruned.
- **Purge wins every race.** Sign-out changes a purge epoch before deleting the caches. Every
  write of a build checks the epoch before and after, and a build that sees it changed deletes
  what it wrote. After sign-out no `door-shell-*` cache exists until the next signed-in online load.
- **Removing the worker.** On every online load of the door page the page fetches `/door-sw.js`
  itself (no-store) BEFORE registering, because `register()` on a phone that already has the worker
  resolves even when the script is gone. If it answers 404 or 410 the page unregisters the worker
  for `/admin/door` and deletes its caches; it probes again if `registration.update()` rejects; a non-production build does the same. Offline or a server error never
  removes it. To remove it deliberately, ship a `/door-sw.js` whose activate handler calls
  `self.registration.unregister()` and deletes every `door-shell-*` cache (described, not built).
- **What the worker handles.** `decideFetch` (`public/door-sw.js:50-69`) answers only a GET
  navigation to exactly `/admin/door` (no query) and a GET of `/_next/static/*`, same origin, with
  no Range or framework (RSC) header. Everything else passes untouched: anything under `/api/`,
  any non-GET, Range and RSC requests, `/_next/image`, other origins, other paths. The filter
  does not look at cookies on the request; a stored response is refused if it carries
  `Set-Cookie` (`door-sw.js:205-237`), a check that can only catch a header an engine leaks.
  Proven by a table of requests in `contracts/checks/door-service-worker/`. Separately, redirects,
  error pages and JSON are never put in the store; but a door navigation (`/admin/door`) the server would redirect can
  still be answered with the stored shell (see "The network wins" above), and the page's own auth
  check decides where it goes.
- **Stored.** The door page HTML and the static files it names, in one cache named
  `door-shell-v1-<hash of the file list>`, so every deployment gets its own name. The manifest is
  written last; a cache without it is treated as half-built and never served. One failed file
  fails the whole install and the previous worker keeps serving.
- **Update rule.** A deployment never changes an open page: it keeps its build until reloaded.
  Each online load of the door page serves the network page, then rebuilds the stored copy in the
  background; the new cache is used only when complete, and the two newest complete caches are
  kept (so a page still running the old build keeps its files). Offline, or when the network does
  not answer within 3 s, the stored page is served. A changed worker script installs and takes
  over request handling without reloading any page.
- **Sign-out leaves nothing usable.** Sign-out wipes the ticket list and deletes every stored page
  cache (the unsent queue is kept). A build in flight when sign-out happens discards itself. If a
  phone was signed out elsewhere, the first online load that redirects to the login page (or
  answers 401/403) purges the cache too. The stored page holds no staff uid and no guest names:
  the page learns the account at run time (see Which account), so another account on the same
  phone finds the list refused (uid check).
- **Readiness.** The stored-page check reads only the current cache (the newest complete one),
  never other caches, so a half-built cache cannot make it look whole. `data-door-ready` on the status strip is true only when the worker is active, the
  page and every file it loaded are stored, the list is complete and belongs to this account, the
  grant is current with a trusted clock, storage is persisted, and the queue is empty. The
  `data-door-ready-*` attributes give each answer separately. G4 stays open: no sentence or mark.
- **Which account.** With no network the page learns the account from the list this phone holds,
  and only when that list's uid equals the uid the server last confirmed. The confirmed uid is
  kept in `localStorage`, so a killed door tab reopened offline still matches its own list. It is
  forgotten at every sign-in, at sign-out, whenever the login page opens (including the redirect
  after an expired session, also one reached by a client navigation, which the worker never sees)
  and on a 401 or 403 from the session route. Each clear also bumps a counter in `localStorage`; a
  session answer that began before a clear is dropped, so a slow answer for the previous account
  cannot write its uid back. Opening the login page also purges the stored door page.
- **Limits.** Images and `/_next/image` are not stored, so images can be missing offline. An older
  tab on a previous build asks the network for chunks it never loaded. One door URL per origin: iOS
  Safari and a home-screen app have separate storage, so each must be opened online once.

## Dependencies on other branches

- Needs the F4/F5 manifest and batch routes (merged to main): `complete`, `pending`, `listStamp`, `paramsChangedAt`,
  signed list stamp, `scanProof`, rate limits.
- The online `/api/admin/checkin` route takes `eventId` and `deviceId`. The phone makes one event
  id per scan and sends it online; if the answer is lost and the scan is then decided offline,
  the queued event reuses the same id, so the server treats it as the same admission.

## Sync behaviour and failure handling

- A request and the reading of its body share one deadline: a stalled body is the same as no
  answer, and the sync lock is always released.
- One scheduler, one pending timer. A failed pull waits 20 s once (with a list), then 120 s, doubling
  up to 120 s with a list and 30 minutes without one (60 deltas and 6 full lists an hour). A 429
  from the upload or the list always waits its `Retry-After`, given as seconds or as an HTTP date.
- After a batch the server rejects as a whole (400, 413) the round sends the oldest events one at
  a time, then doubles the batch size on every answered request (up to 200); a rejection above
  size 1 returns the size to 1. An event rejected on its own stays on the phone, counts as unsent
  and is skipped for the rest of this page session only (memory); a reload tries it again. The
  good events are acknowledged and removed. One upload round makes at most 8 requests, and the
  next round starts at 200 again after a wait of at least 2 minutes. Nothing leaves the queue
  without an acknowledgement.
- A scan decided offline marks the entry as admitted inside one store transaction that re-reads
  the current entry. A void a sync wrote in the meantime always wins.
- Stored list records are validated on read; a record that fails is treated as no list (the phone
  refuses to decide offline).

## Open gaps (no approved wording or visual, spec B9)

Each is marked `G<n>` in the code. G1 and G2 and G3: `components/admin/DoorStatusStrip.tsx`.
G4 (readiness, F8: `components/admin/DoorStatusStrip.tsx`, `lib/door-offline/readiness.ts`), G5, G9 and the clock, storage and persistence warnings: exposed only as `data-door-*`
attributes on the strip. G6: `components/admin/DoorResultBanner.tsx` and
`components/admin/doorOfflineResult.ts`. G7, G12, G13: `components/admin/doorOfflineResult.ts`.
G8 (a warning before signing out with scans still queued): `components/admin/useAdminSignOut.ts`,
not built; the sign-out wipe itself is built. G10 (a "work offline" switch) and G11 (the
void action, F6) are not part of F7.
