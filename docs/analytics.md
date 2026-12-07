# Analytics (GA4 on every page)

GA4 reports every SAOC and National Show (NOS) page, the staff tools included, with no visitor or staff
personal data reaching Google. Safety comes from templating and a closed event schema, never from silence.
There is no excluded path list.

## How it works

- `lib/analytics.ts` holds the measurement ID, the live-host gate (`isLiveAnalyticsHost`) and the two
  bootstrap commands (`js`, `config`). The config sets `send_page_view: false`,
  `allow_google_signals: false` and `allow_ad_personalization_signals: false`. There is no `user_id`, no
  user properties and no linker.
- `components/analytics/GoogleAnalytics.tsx` is mounted once in `app/layout.tsx`, the only root layout. It
  installs the collect guard when the module loads, before the loader exists, on every host. On a live host
  (`saoc.co.za`, `www.saoc.co.za`, `nos.saoc.co.za`) it bootstraps gtag, renders the loader
  (`GoogleAnalyticsTag`, `afterInteractive`) and sends one `page_view` per templated location.
- `lib/analytics/client.ts` is the only code, with `lib/analytics.ts`, that talks to gtag or `dataLayer`.
  Every call is wrapped so an error, an ad blocker or an offline browser changes nothing on the page.
- `components/analytics/useAnalytics.ts` gives public components the same client for `track` and `outbound`.

## Route table and templating

`lib/analytics/sanitise.ts` `resolveRoute(pathname)` never returns null. Query and hash are dropped, and
the title is a static string per route. Dynamic pages report their template, never the typed slug: GA sees
`/tickets/[slug]`, `/events/[slug]` and `/societies/[slug]` whatever the visitor typed, so a name typed into
one of those URLs never leaves the browser. An archive page reports its year only when it is `20NN`;
anything else is `/archive/[year]`. Which ticket, event or society was viewed is not in GA's page reports; the
ticket funnel events carry only the item enum, price and quantity. A content page is reported by its path only if it is
in the closed `CONTENT_PAGES` list (or is an archive page); the SAOC and NOS catch-alls always render
a 404, so any other unmatched path is reported as `/[not-found]`, with no `/national-show` prefix. A typed
404 path is whatever the visitor typed (a name, a reference), so it never leaves the browser in the collect
`dl`, the client page_view or a same-origin referrer. A new content page must be added to `CONTENT_PAGES`;
the tree check fails until it is. Every not-found page also renders `data-analytics-not-found`
(`app/not-found.tsx` renders it directly, the SAOC and NOS not-found pages use
`AnalyticsMarker kind="not-found"`) and the client reads it. A cross-origin referrer is reduced to its
origin; an own-origin referrer goes through the route table, so a referrer from a 404 page is
`/[not-found]` too.

## Collect guard

`lib/analytics/collect-guard.ts` wraps `navigator.sendBeacon`, `fetch`, `XMLHttpRequest`, the image `src`
setter and `img.setAttribute('src', ...)`. A hit to a GA or Tag Manager collect endpoint is rebuilt from a
closed allowlist, never filtered: only listed keys are copied into a new hit. This covers enhanced measurement
events that gtag produces on its own. The guard fails closed: if gtag.js changes shape, data is lost, not
privacy.

The guard reads the target URL of every call once, inside a `try`: a string as is, a Request-like object by
its `url`, anything else coerced with `String()` exactly once. Anything that is not provably a collect URL
(a normal request, `null`, `undefined`, a Symbol, an object whose getter throws) goes to the native
`sendBeacon`, `fetch`, `xhr.open`, image `src` setter or `setAttribute`, so it returns, throws or rejects
exactly as it would without the guard. When the guard coerced the target, native gets the coerced string,
which is what native would have made of it, so a `toString` with side effects still runs once. `setAttribute`
coerces the attribute name the same way (a String object or any object with `toString`), once, inside the
`try`. A collect `fetch` whose `init` cannot be read is dropped quietly.

- Every copied key is closed by construction: a constant, a closed enum or a number checked numerically
  against a range, so no free text, slug or long digit run (a phone number, an id) can pass:

  | Key | Rule |
  |---|---|
  | `v` | equals `2` |
  | `tid` | equals `GA_MEASUREMENT_ID` from `lib/analytics.ts`, the one constant the tag loads |
  | `cu` | equals `ZAR` |
  | `cid` | GA client id: 5 to 10 random digits, a dot, unix seconds 1.6e9 to 4.1e9 |
  | `sid` | unix seconds, 1.6e9 to 4.1e9 |
  | `sct`, `_s`, `_p` | integers, 1 to 999, 1 to 9,999 and 1 to 16 digits |
  | `_et`, `engagement_time_msec` | integer milliseconds, 1 to 3,600,000 |
  | `seg`, `_fv`, `_nsi`, `_ss`, `_ee` | `0` or `1` |
  | `ul` | two lowercase letters, optionally a dash and two more (`en`, `en-za`) |
  | `sr` | `WxH`, each 100 to 20,000 |
  | `pr1` to `pr10` | item id from the closed enum `ITEM_IDS` (`ticket`, `stand`), at most one quantity `qt` (1 to 99) and one price `pr` |
  | money (`epn.value`, item price) | 0 to 1,000,000, at most 2 decimals, no exponent or leading zero |

  `gtm`, `gcd`, `tag_exp`, `npa` and `dma` (Tag Manager and consent-mode internals) are not copied: the site
  uses gtag.js with no Consent Mode and no ads. Any other item index (`pr0`, `pr01`, `pr11`) drops the line.
  The client schema uses the same rules (`ITEM_IDS`, `MAX_ITEMS` = 10, `isMoneyNumber`), so a bad event is
  refused before it is sent. `buildEvent` then rounds `value` and each item `price` to cents, so a float
  artefact such as `0.1 + 0.2` leaves the client as exactly what the guard's money text rule accepts.
- `dl`, `dr` and `dt` are rebuilt from the route table, `en` must be on the event allowlist, and `ep.*` and
  `epn.*` must be in the event's schema and pass its rule (`link_origin` exactly what the outbound rule
  produces: an origin with no path, or `mailto:` or `tel:`).
- An unknown key (`uid`, `user_id`, `up.*`, `upn.*`, a query key, a future gtag key) is never copied.
- A listed key with a bad format, or sent more than once, drops the whole line. A batched body is checked line
  by line, and a non-string body is dropped.
- The head line (the URL query) must carry its own `dl` on one of our origins, or the whole hit is dropped: a
  hit whose page cannot be classified never leaves. A body line without `dl` inherits the head's page.
- Staff wins in a batch: a body line is a staff line if the head is staff or its own `dl` is staff, so a mixed
  batch never upgrades a staff line to public, and a staff line keeps `page_view` only.
- Our code never sets an identifier. `cid` and `_p` are generated by gtag.js, and no code under `app`,
  `components` or `lib` sets `cid`, `client_id` or `_p` or calls `gtag('set', ...)` (static check `ids`).
- On `XMLHttpRequest`, a later `open()` to any other URL, or `abort()`, clears a pending collect request, so a
  reused object sends the unrelated request with its own URL, headers and body, and an aborted one sends
  nothing. `setAttributeNode`, `setAttributeNS` and `innerHTML` image paths are not intercepted; gtag.js does not
  use them.

## Events (closed schema)

Allowlist: automatic events (`page_view`, `session_start`, `first_visit`, `user_engagement`) plus
`view_item_list`, `view_item`, `begin_checkout`, `add_payment_info`, `purchase`, `generate_lead`,
`outbound_click` (origin only) and `file_download` (extension only). Parameters are the item enum
(`ticket` or `stand`), quantities, rand amounts, a form id or an origin, never an identifier. Ticket slugs are
editor-made in the CMS, so every ticket type reports as `ticket`; price and quantity tell the tiers apart.

| Event | Fired by |
|---|---|
| `view_item_list` | `TicketListView`, ticket hub |
| `view_item` | `TicketItemView`, ticket type page |
| `begin_checkout`, `add_payment_info` | `TicketPurchaseForm`, when the order is handed to the gateway |
| `purchase` | `PurchaseEvent`, confirmation page |
| `generate_lead` | `LeadEvent` in the vendor apply, vendor register, event submit and contact forms |

Purchase fires only when `purchaseAllowed({paid, realness, testMode, total})` is true: paid exactly true,
realness exactly `'real'`, test mode exactly false, and total a finite number above 0. A comp ticket is a
paid, real order with amount 0 (`lib/comp-tickets.ts`), so it never fires purchase. On the confirmation
page the order's own environment decides: a live order is real, anything else is test, and a test order also renders
`data-analytics-test`, which silences the checkout events.

A purchase is sent once per order per browser session. The confirmation page makes the dedupe key on the
server with `purchaseDedupeKey(orderId)` (`lib/analytics/purchase-key.ts`): the first 16 hex characters of a
sha256 over the order's internal Firestore id, never the booking reference. It reaches `PurchaseEvent` as the
`dedupeKey` prop and is never sent to GA. `lib/analytics/purchase.ts` keeps the last 20 keys in sessionStorage
(`saoc-ga-purchase-sent`): a reload of a reported order sends nothing, two different orders with the same total
and items both send, and a missing or malformed key sends no purchase at all. `PurchaseEvent` sends through
`sendPurchaseOnce`, which records the key only when gtag accepted the event: a rejected or failed send (an
invalid value, a blocked or throwing gtag) leaves the key unrecorded, so the next load can still report the
order. Blocked storage costs at most one repeat event.

## Staff routes

Admin, studio, door, admin-fixtures and api routes are staff routes. They send `page_view` only
(`STAFF_EVENTS`): the guard also drops `session_start`, `first_visit` and `user_engagement` there, so session
counts do not start on a staff page. A path is classified on its decoded segments, so `/%61dmin` is still an
admin path; any `%` in the first segment, or a segment that does not decode, is treated as staff
(`/admin/[...path]`), because a visitor never types one. The client suppresses `track` and `outbound` there
and the guard drops any custom event. Staff
code (`app/admin`, `app/studio`, `app/admin-fixtures`, `components/admin|door|studio`) never calls `track`,
`outbound` or `useAnalytics`. The studio collapses to `/studio`: the embedded Sanity Studio carries document
ids in its own history, so only the route shell is sent.

## Door service worker and offline

The door works offline. GA fails silently, so a blocked or failed hit changes nothing. The door service
worker (`public/door-sw.js`, PR 353) must not cache gtag or anything from a Google host: it passes every
cross-origin request through, and it must not mention gtag or googletagmanager. Its door-document identity
check stays intact, and the GA bootstrap in the door page carries no email.

## Privacy policy

The published privacy policy still says there is no analytics. That wording is a follow-up Lee-Ann takes past
the lawyers; this change writes no policy copy.

## CSP

The current policy is Report-Only. If it is ever enforced, add `googletagmanager.com` and
`google-analytics.com` (script, connect, img) in the same change.

## Owner checklist (GA admin, manual)

In the web stream: turn off enhanced measurement items (history page changes, scroll, outbound clicks, site
search, video, file downloads, form interactions); Google signals off; advertising reporting off;
user-provided data collection off; email and URL query redaction on (`ref`, `token`, `name`, `code`, `a`);
retention 2 months. The stream ID is public by design and stays in `lib/analytics.ts`.

## Checks

`.agent/memory/project/specs/post-golive-fixes-dec5/checks/check_f13_static.py` and
`check-f13-analytics.mts` (assertions A1 to A18). Adding a route id to `sanitise.ts` needs a row in
`pii-fixtures.json`.
