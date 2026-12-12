# Beta sign-in

On the beta sites (`beta.saoc.co.za` and `beta.nos.saoc.co.za`) a tester signs in on a page styled
like the admin login instead of typing into the browser's password box. The live sites and any
unknown host behave exactly as before.

## What a tester sees

1. They open a beta address. The page shows "Beta test site" and "Sign in" with the usual email and
   password fields, plus the Google button.
2. If their address is allowed, the page says "Signed in. Opening the page…" and reloads the page
   they asked for. They stay signed in for five days on that beta site.
3. If not, they see: "This email address is not on the list for the test site. Please ask the SAOC
   website team to add it, or sign in with a different address."

Who is allowed: every admin (the same rule as `/admin`), plus every verified email on the tester
list. The list is empty by default.

## Add a tester

1. Open the `SAOC_APP_SECRETS` bundle (see `docs/secret-bundles.md`).
2. Set `BETA_TESTER_ALLOWLIST` to a comma-separated list of email addresses, for example
   `anna@example.com,piet@example.com`. Case and spaces do not matter.
3. Roll the new bundle version out. The tester needs a Firebase account with a verified email
   (the usual password reset email creates and verifies one).

## Setup

`BETA_WALL_SESSION_SECRET` (in `SAOC_APP_SECRETS`) must be a random string of at least 32
characters. Without it the sign-in answers "Signing in to the test site is not working right now.
Please try again later." and nobody gets a pass. Changing it signs every tester out.

## Changing the defaults

- Pass lifetime: `BETA_PASS_TTL_MS` in `lib/beta-wall/pass-cookie.ts` (five days).
- Who is allowed: `lib/beta-wall/eligibility.ts`.

## How it works

- `proxy.ts` checks the pass cookie `__Host-saoc_beta_pass` on every beta request. Valid pass or
  valid Basic credentials: the request goes on. A browser asking for a page is rewritten to
  `/beta-wall/sign-in`; everything else gets a plain 401 with no password prompt. Only the build
  files under `/_next/static/` and the sign-in POST are open.
- `POST /api/beta-wall/session` checks the Firebase ID token, checks eligibility and sets the
  cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, no `Domain`, so it belongs to one beta host).
- The pass is signed with HMAC-SHA256 and carries the host, issue time and expiry. A pass for one
  beta host is refused on the other.
- Browser-driven Playwright checks must not rely on `httpCredentials`. The beta hosts send no
  `WWW-Authenticate` challenge, and `send: 'always'` applies to `APIRequestContext` only, so a
  browser page given `httpCredentials` lands on the sign-in card. Use
  `useBetaBasicAuth(context, user, password)` from `contracts/checks/_lib/beta-basic-auth.mjs`,
  which adds `Authorization: Basic` only on requests to a beta host.
  `lib/beta-wall/browser-basic-auth-guard.test.ts` fails if a script pairs `httpCredentials`
  with a beta host. Keep `httpCredentials` for `APIRequestContext` use only.

Tests: `lib/beta-wall/beta-wall.test.ts` and `lib/live-beta-split/`.
