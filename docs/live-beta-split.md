# Live and beta split: the environment core

One codebase serves two environments. The LIVE site takes real payments. The BETA site sits
behind a password and uses the payment sandbox. This page covers the environment core
(`lib/deploy-env.ts`, `lib/request-deploy-env.ts`). Nothing imports it yet, so it changes no
behaviour.

## The four hostnames

| Hostname | Environment | Site |
|---|---|---|
| saoc.co.za (and www.saoc.co.za) | live | SAOC |
| nos.saoc.co.za | live | National Show |
| beta.saoc.co.za | beta | SAOC |
| beta-nos.saoc.co.za | beta | National Show |

## The host table

| Host | Environment | Site |
|---|---|---|
| saoc.co.za, www.saoc.co.za | live | saoc |
| nos.saoc.co.za | live | nos |
| beta.saoc.co.za | beta | saoc |
| beta-nos.saoc.co.za | beta | nos |
| localhost, 127.0.0.1, dev.saoc.co.za / nos.localhost | local (never on App Hosting) | saoc / nos |
| anything else, nothing, or names that disagree | unknown | none |

Matching is by exact hostname after lower-casing, dropping the port and dropping one trailing
dot. A prefix or suffix never matches (`evilbeta.saoc.co.za` and
`beta.saoc.co.za.evil.example` are unknown). Local names count only off App Hosting.

## The agreement rule

The request's `Host` and every comma-separated `X-Forwarded-Host` entry are looked up in the
table. Names the table does not know are dropped. The names that remain must all point at one
environment and one site. If they point at two, or at none, the host is **unknown**.

So a client cannot turn a beta request into a live one by sending its own `X-Forwarded-Host`:
the two names disagree and the request fails closed. The App Hosting address
(`*.hosted.app`) is never in the table; the custom domain it forwards decides.

## What unknown means

An unknown host can take no payment (`off`), reaches no payment keys, always gets the 401
prompt, and the password never opens it. Code never defaults to live or to beta.

## What each environment does

| Environment | Wall | Indexing | Payment mode | Admin notices | Mail cap |
|---|---|---|---|---|---|
| live | until `SITE_PUBLIC_LAUNCH=true` | after launch | `live` if `LIVE_PAYMENTS_ENABLED=true`, else `off` | full list | none |
| beta | always | never | `sandbox` | Brad only | 30 per UTC day |
| local | none | never | `sandbox` | Brad only | 30 |
| unknown | always 401 | never | `off` | Brad only | no mail |

The door scanner reads unknown as live, the stricter side.

## Files

- `lib/deploy-env.ts`: pure functions and constants, no imports, safe in Edge middleware and
  client bundles. It names payment keys but never holds a value.
- `lib/request-deploy-env.ts`: server-only adapter that reads `Host` and `X-Forwarded-Host`
  from the request headers. `requestHostContext()` uses `next/headers`, so a route that calls
  it is dynamic.
- `lib/deploy-env.test.ts`: unit tests, run in CI with `tsx --test`.
