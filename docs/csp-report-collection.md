# CSP report collection

The site sends `Content-Security-Policy-Report-Only` with `report-uri /api/csp-report` and
`report-to csp-endpoint` (header `Reporting-Endpoints: csp-endpoint="/api/csp-report"`). The
policy is NOT enforced; nothing is blocked. This step only measures what an enforced policy would
break.

## What is stored

`POST /api/csp-report` accepts the legacy `application/csp-report` body and the Reporting API
`application/reports+json` array (any content type, body capped at 32 KB (a Chrome report carries a ~1.6 KB `originalPolicy`, so 10 fit), at most 10 reports per
request). It always answers 204 and never sends email. The logic is in `lib/csp-report-handler.ts`.

Firestore collection `cspReportCounts`: one document per (effective directive, blocked origin,
page path), id = hash of those three values. There is no date in the key. Fields:
`effectiveDirective`, `blockedOrigin` (origin or keyword such as `inline`, `eval`, `data`),
`documentPath` (no query, no fragment), `count`, `firstSeen`, `lastSeen`. No IP, user agent, full
URL or user data is stored.

Path segments are an allowlist: a segment is kept only when `isPublicSlug` (lib/analytics/sanitise.ts)
accepts it, after allowing a leading ordinal such as `19th-`, and it is not an id-like token
(longer than 48 characters, more than four digits, a grouped code, or an unbroken token of 16 or
more letters and digits). Everything else, including emails, ticket codes, base64 and anything with
capitals, collapses to `:x`. `/events/19th-south-african-national-orchid-show` and
`/societies/orchid-society-of-pretoria` are kept; `/t/SAOC-2027-ABCDEFGHJKMN` becomes `/t/:x`.

## Cost: Firebase must cost zero

Firestore free quota: 20,000 writes, 50,000 reads and 20,000 deletes a day, 1 GiB stored
(https://firebase.google.com/docs/firestore/pricing). Order of checks, cheapest first:

1. Body size and parse (no Firestore).
2. In-memory per-instance budget: 60 REPORTS per client per hour, charged by report count, so one
   client cannot spend the global 750 (no Firestore). A request over budget is refused whole.
3. Per-instance durable guard (no Firestore): once the counter answers `denied` the instance makes
   no durable call until that counter window ends; after `unavailable` it makes none for 60
   seconds; and it makes at most 20 durable calls an hour in total, across all clients.
4. One durable global counter (`rateLimitWindows`, scope `csp-report-global`), charged per
   REPORT: a request with 10 reports uses 10 of the 750 reports allowed per 24 hour window. A
   request that would pass the cap is denied by a read-only transaction: no write.
5. One count write per stored report.

Residual risk: the budget is per instance and per client key. An attacker with many addresses, or
spread over many instances, is bounded only by the durable global counter (750 reports a day), so
they can use up that day's budget and hide real reports; they cannot raise the write cost.

If the durable counter is denied or unavailable (timeout, store error) the reports are dropped and
the reply is still 204: this is telemetry, so a limiter outage never becomes uncounted writes.

Worst case: 750 reports a window, at most 2 writes per report (the report and its counter share),
and a fixed window can be spent twice in one Pacific day: 750 x 2 x 2 = 3,000 writes a day, about
15% of the free 20,000. Reads: a durable call is one counter read, plus one read per stored report. The guard caps counter
reads at 20 an hour per instance, so 20 x 24 x 2 instances (`maxInstances: 2` in apphosting.yaml)
= 960 a day, whatever the number of client addresses. Stored reports are capped by the global
counter: 750 x 2 windows = 1,500 reads. Worst case about 2,500 reads a day against the free
50,000. A request the guard turns away may be a real report that is lost; that is accepted for
telemetry. Booking references (for example `SAOC-2027-ABC...`, in any letter case) collapse to `:x`.

## Retention: bounded by design, no TTL

Firestore TTL deletes have no free usage and need billing enabled (same pricing page), so no TTL
policy is used. Storage is bounded by design instead: the key has no date, so repeated reports of
the same violation increment one document. New documents are limited to the 750 reports a day,
and each is under 1 KB, so even a flood adding only new keys stays far below the 1 GiB free
storage for years. Delete old `cspReportCounts` documents by hand after enforcement ships.

## Next step

After about a week, list the top documents by `count` for the last 7 days. Decide for each blocked
origin whether to add it to the policy or leave it blocked. A later PR can then enforce, with
`Content-Security-Policy` replacing the report-only header. `/api/csp-report` is exempt from the
beta wall (`proxy.ts`) so browsers on beta can post.
