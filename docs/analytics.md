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

`lib/analytics/sanitise.ts` `resolveRoute(pathname)` never returns null. Query and hash are dropped, a
segment that is not a public slug (booking reference shape, long digit run, long hex string) becomes
`[slug]`, an unknown path becomes `/[...path]` or a templated family, and the title is a static string per
route. A typed not-found path is reported as `/[not-found]`: every not-found page renders
`data-analytics-not-found` (`app/not-found.tsx` renders it directly, the SAOC and NOS not-found pages use
`AnalyticsMarker kind="not-found"`) and the client reads it. A cross-origin referrer is reduced to its
origin; an own-origin referrer goes through the route table.

## Collect guard

`lib/analytics/collect-guard.ts` wraps `navigator.sendBeacon`, `fetch`, `XMLHttpRequest` and the image
`src` setter. For a hit to a GA or Tag Manager collect endpoint it keeps only allowlist events, rewrites
`dl`, `dr` and `dt` from the route table, deletes `uid` and user properties, deletes event parameters outside
the schema, and drops a line that still looks like an email, a booking reference or a token. This covers
enhanced measurement events that gtag produces on its own. A request that is not a collect hit passes through
unchanged. The guard fails closed: if gtag.js changes shape, data is lost, not privacy.

Each kept event parameter must pass the same rule the client schema applies, not only a character set:
`engagement_time_msec` is digits only, and `link_origin` must be exactly what the outbound rule produces (an
origin with no path, or the `mailto:` or `tel:` scheme). Every occurrence of every key is checked, in the URL
and in each line of a batched body, so a key sent twice must pass twice; a line with more than one `en` is
dropped. On `XMLHttpRequest`, a later `open()` to any other URL clears a pending collect request, so a reused
object sends the unrelated request with its own URL, headers and body.

## Events (closed schema)

Allowlist: automatic events (`page_view`, `session_start`, `first_visit`, `user_engagement`) plus
`view_item_list`, `view_item`, `begin_checkout`, `add_payment_info`, `purchase`, `generate_lead`,
`outbound_click` (origin only) and `file_download` (extension only). Parameters are public ticket slugs,
quantities, rand amounts, a form id or an origin, never an identifier.

| Event | Fired by |
|---|---|
| `view_item_list` | `TicketListView`, ticket hub |
| `view_item` | `TicketItemView`, ticket type page |
| `begin_checkout`, `add_payment_info` | `TicketPurchaseForm`, when the order is handed to the gateway |
| `purchase` | `PurchaseEvent`, confirmation page |
| `generate_lead` | `LeadEvent` in the vendor apply, vendor register, event submit and contact forms |

Purchase fires only when `purchaseAllowed({paid, realness, testMode})` is true: paid exactly true,
realness exactly `'real'`, test mode exactly false. On the confirmation page the order's own environment
decides: a live order is real, anything else is test, and a test order also renders
`data-analytics-test`, which silences the checkout events. A purchase is sent once per browser session.

## Staff routes

Admin, studio, door, admin-fixtures and api routes are staff routes. They send `page_view` and automatic
events only. The client suppresses `track` and `outbound` there and the guard drops any custom event. Staff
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
