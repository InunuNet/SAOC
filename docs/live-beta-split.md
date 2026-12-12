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
| beta.nos.saoc.co.za | beta | National Show |

## The host table

| Host | Environment | Site |
|---|---|---|
| saoc.co.za, www.saoc.co.za | live | saoc |
| nos.saoc.co.za | live | nos |
| beta.saoc.co.za | beta | saoc |
| beta.nos.saoc.co.za | beta | nos |
| localhost, 127.0.0.1, dev.saoc.co.za / nos.localhost | local (never on App Hosting) | saoc / nos |
| anything else, nothing, or names that disagree | unknown | none |

Matching is by exact hostname after lower-casing, dropping the port and dropping one trailing
dot. A prefix or suffix never matches (`evilbeta.saoc.co.za` and
`beta.saoc.co.za.evil.example` are unknown). Local names count only off App Hosting.

## The agreement rule

The request's `Host` and every comma-separated `X-Forwarded-Host` entry are checked in order:

- A malformed entry makes the host **unknown**. That covers an empty entry (a header that is
  present but empty, or a trailing comma), a comma inside `Host`, userinfo (`@`), a slash, a
  space, an empty port, `..` and IPv6 brackets. A header that is absent adds nothing.
- Platform names (`*.run.app`, `*.hosted.app`) abstain: they never vote. Cloud Run delivers
  `Host` as the run.app service name and the public name in `X-Forwarded-Host`.
- A well-formed name that is not in the table also makes the host unknown.
- The remaining names must all point at one environment and one site. Two pairs, or none,
  means unknown.

So a client cannot turn a beta request into a live one by sending its own `X-Forwarded-Host`:
the names disagree and the request fails closed. Names are matched after lower-casing, with
one trailing dot and a `:port` dropped.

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

Unknown has no admin-notice audience. The door scanner has its own unknown state: the testing
switch reads off and cannot be set, and no admission is written.

## Stamped records

A payment record is live when `issuedInTestMode` is `false`, beta when it is `true` or missing,
and unknown for anything else. A form record is live when `deployEnv` is missing or `live`, beta
when `beta`, unknown for anything else. An unknown record is visible in no environment, and a
malformed payment record still holds its seat everywhere so capacity is never oversold.

## Files

- `lib/deploy-env.ts`: pure functions and constants, no imports, safe in Edge middleware and
  client bundles. It names payment keys but never holds a value.
- `lib/request-deploy-env.ts`: server-only adapter that reads `Host` and `X-Forwarded-Host`
  from the request headers. `requestHostContext()` uses `next/headers`, so a route that calls
  it is dynamic.
- `lib/deploy-env.test.ts`: unit tests, run in CI with `tsx --test`.

## Routing per environment (F3)

`proxy.ts` decides in this order: the six exempt webhook paths pass on every host; `www.saoc.co.za`
answers 308 to the apex keeping path and query; the environment's `wallPolicy` decides the prompt,
whether credentials count, and noindex plus no-store; then the `/go/saoc/...` and `/go/nos/...`
cross-site hops; then routing by site. An unknown host is 401 for everything except the exempt
paths. Every redirect target is built from `originsFor(env)` or `canonicalRedirectOrigin`, never
from a request header or query value, so a hop cannot leave the four fixed origins.

- Live stays walled and noindex until `SITE_PUBLIC_LAUNCH` is exactly `true`. Beta is walled and
  noindex always, whatever the flag says. There is no wall-off switch any more.
- A cross-site link in the page is `crossSiteHref(site, path)`, a `/go/...` path. The proxy turns it
  into the partner site of the visitor's own environment, so a beta page never links to live.
  `lib/link-target.ts` treats a `/go/<other site>` href as leaving the site (new tab).
- Links in mail come from `requestOrigins(request)` (`lib/request-origins.ts`): a beta request mails
  beta links. Admin review links go to the NOS host of the sending environment.
- `robots.txt` is disallow-all unless the environment is live and launched; the sitemap lists the
  request environment's own origin. An unknown host gets an empty sitemap.
- Admin state-changing requests accept an `Origin` only from the four environment origins in
  production. `www.saoc.co.za` and `old.saoc.co.za` are refused.
- `apphosting.yaml` sets the live origins. `SITE_URL` is removed; nothing reads it.

- On beta hosts a tester now meets a styled sign-in page instead of the browser's password box; see `docs/beta-wall-signin.md`.

Tests: `lib/live-beta-split/hosts-routing.test.ts` (HR1 to HR23).
