# CSP report collection

The site sends `Content-Security-Policy-Report-Only` with `report-uri /api/csp-report` and
`report-to csp-endpoint` (header `Reporting-Endpoints: csp-endpoint="/api/csp-report"`). The
policy is NOT enforced; nothing is blocked. This step only measures what an enforced policy would
break.

## What is stored

`POST /api/csp-report` accepts the legacy `application/csp-report` body and the Reporting API
`application/reports+json` array (any content type, body capped at 8 KB, at most 10 reports per
request). It always answers 204 and never sends email.

Firestore collection `cspReportCounts`: one document per UTC day and per
(effective directive, blocked origin, page path), id = hash of those four values. Fields: `day`,
`effectiveDirective`, `blockedOrigin` (origin or keyword such as `inline`, `eval`, `data`),
`documentPath` (no query, no fragment, long opaque segments shown as `:x`), `count`, `firstSeen`,
`lastSeen`, `expiresAt` (45 days; add a Firestore TTL policy on it). No IP, user agent, full URL or
user data is stored.

## Limits

Durable limiter (`rateLimitWindows`): 60 reports per IP per hour, and 3000 per day across all
visitors (scopes `csp-report` and `csp-report-global`). Past a limit the report is dropped and the
reply is still 204.

## Next step

After about a week, list the top documents by `count` for the last 7 days. Decide for each blocked
origin whether to add it to the policy or leave it blocked. A later PR can then enforce, with
`Content-Security-Policy` replacing the report-only header. `/api/csp-report` is exempt from the
beta wall (`proxy.ts`) so browsers on beta can post.
