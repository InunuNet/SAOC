# GA4 traffic report

One command that pulls the SAOC GA4 traffic report (property 540706122) as markdown.

```bash
pnpm -s ga:report                               # 2026-12-07 to today, all hosts, stdout
pnpm -s ga:report --from 2026-12-07 --to today --host saoc > .agent/memory/scratch/ga-report.md
```

Options: `--from YYYY-MM-DD`, `--to YYYY-MM-DD|today`, `--host saoc|nos|all`. The script only writes to stdout; redirect with `>` to save it (there is no `--out`).

Sections: headline, by site, by day, channels, top 20 pages, landing pages (query strings
removed), referrers, devices, countries, cities, key events with purchase revenue, and a
data-notes block.

## Auth model: keyless impersonation

The script runs `gcloud auth print-access-token --impersonate-service-account=ga-reader@saoc-webapp.iam.gserviceaccount.com`
and uses the short-lived token against the GA4 Data API. There is no key file, no stored
secret and no new dependency: a key would be a long-lived credential to leak, whereas an
impersonated token lasts about an hour and exists only in memory. The token is never printed,
logged or written. Requests carry `x-goog-user-project: saoc-webapp`.

Requirements: you are signed in with gcloud as a user allowed to impersonate `ga-reader`, and
`ga-reader` has Viewer on the GA4 property.

## Errors

- 403 from GA4: `ga-reader` lacks Viewer on the property. Add it in GA4 Admin, then retry.
- gcloud impersonation failure: IAM has not propagated yet (wait a few minutes) or gcloud is
  not signed in (`gcloud auth login`).

Both print a one-line fix and exit non-zero.

## Tests

`node --test scripts/ops/ga-report.test.mjs` (fetch and token getter are injected).
