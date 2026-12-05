# SAOC Website — Launch Checklist

**Owner:** Brad (InunuNet)  
**Status:** Code complete. Awaiting Brad's accounts + DNS actions.  
**Last reviewed:** 2026-06-14

Use this as your sequential checklist from "code done" to "site live at saoc.co.za."

---

## 1. Prerequisites — Accounts

| Account | Status | Notes |
|---------|--------|-------|
| Firebase (InunuNet) | Existing | Blaze plan required for App Hosting |
| Sanity CMS | Existing | Project ID `26yfbug4`, dataset `production` |
| Resend (email) | Required | Sign up at resend.com; verify saoc.co.za domain |
| Domain registrar | Required | Transfer saoc.co.za away from current registrar |
| Stripe SA | Phase D2/D4 only | Required for ticketing buy flow — not needed for launch |

---

## 2. Environment Variables

### 2a. Local dev (`.env.local`)

Copy `.env.local.example` → `.env.local` and fill in all values:

```
NEXT_PUBLIC_FIREBASE_API_KEY=          # Firebase console → Project Settings → Web app
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=
NEXT_PUBLIC_FIREBASE_PROJECT_ID=
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=
NEXT_PUBLIC_FIREBASE_APP_ID=

FIREBASE_ADMIN_PROJECT_ID=             # Service account JSON
FIREBASE_ADMIN_CLIENT_EMAIL=
FIREBASE_ADMIN_PRIVATE_KEY=            # Paste the full quoted string with literal \n chars

RESEND_API_KEY=re_...                  # Resend dashboard → API Keys
RESEND_FROM_ADDRESS=SAOC <noreply@saoc.co.za>

NEXT_PUBLIC_SANITY_PROJECT_ID=26yfbug4
NEXT_PUBLIC_SANITY_DATASET=production
SANITY_API_READ_TOKEN=                 # Sanity → API → Tokens → viewer token
SANITY_API_TOKEN=                      # Sanity → API → Tokens → editor token (for seed script)
SANITY_REVALIDATE_SECRET=              # Any random string ≥32 chars; the value Sanity's webhook sends in the x-sanity-secret header
```

### 2b. Firebase App Hosting secrets (production)

Server-only secrets go into Google Secret Manager, not `apphosting.yaml` (never commit secrets).

In the Firebase console → App Hosting → your backend → Environment:

| Secret name (SM) | Value |
|-----------------|-------|
| `FIREBASE_ADMIN_CLIENT_EMAIL` | From service account JSON |
| `FIREBASE_ADMIN_PRIVATE_KEY` | From service account JSON |
| `RESEND_API_KEY` | From Resend dashboard |
| `SANITY_API_READ_TOKEN` | Viewer token from Sanity |
| `SANITY_REVALIDATE_SECRET` | Same random string used in `.env.local`; the value Sanity's webhook sends in the `x-sanity-secret` header |

Then update `apphosting.yaml` to reference them — add under `env:`:

```yaml
  - variable: FIREBASE_ADMIN_PROJECT_ID
    value: "your-project-id"   # safe to inline — not a secret
    availability:
      - RUNTIME
  - variable: FIREBASE_ADMIN_CLIENT_EMAIL
    secret: FIREBASE_ADMIN_CLIENT_EMAIL
    availability:
      - RUNTIME
  - variable: FIREBASE_ADMIN_PRIVATE_KEY
    secret: FIREBASE_ADMIN_PRIVATE_KEY
    availability:
      - RUNTIME
  - variable: RESEND_API_KEY
    secret: RESEND_API_KEY
    availability:
      - RUNTIME
  - variable: RESEND_FROM_ADDRESS
    value: "SAOC <noreply@saoc.co.za>"
    availability:
      - RUNTIME
  - variable: SANITY_API_READ_TOKEN
    secret: SANITY_API_READ_TOKEN
    availability:
      - BUILD
      - RUNTIME
  - variable: SANITY_REVALIDATE_SECRET
    secret: SANITY_REVALIDATE_SECRET
    availability:
      - RUNTIME
```

---

## 3. Seed the Sanity CMS

The seed script populates all 21 societies, board members, events, shows, partners, and provinces.

```bash
# With .env.local filled in (SANITY_API_TOKEN must be the editor/write token):
pnpm seed --apply
```

Expected output: upserted messages for each record. Safe to re-run — it uses `createOrReplace`.

After seeding, open `/studio` locally (or at your Firebase App Hosting URL) to verify data appears.

---

## 4. Configure Sanity Webhook (ISR Revalidation)

In Sanity → API → Webhooks → create new:

- **URL:** `https://beta.saoc.co.za/api/revalidate` (route: `app/api/revalidate/route.ts`). Use the beta origin until the apex DNS cutover lands (the bare `saoc.co.za` still serves the old site; see `apphosting.yaml` `SITE_URL`), then change it to `https://saoc.co.za/api/revalidate`.
- **Dataset:** `production`
- **Trigger on:** Create, Update, Delete
- **HTTP method:** POST
- **HTTP Headers:** add one header, name `x-sanity-secret`, value = the `SANITY_REVALIDATE_SECRET` secret (Secret Manager, mapped in `apphosting.yaml`)
- **Secret field:** leave empty. It makes Sanity sign the payload, and the route does not verify signatures; it only compares the `x-sanity-secret` header to `SANITY_REVALIDATE_SECRET`. Do not use the `?secret=` query form: secrets in URLs end up in logs.
- **Projection:** keep `_type` in the payload (the default projection includes it). The route always revalidates the `sanity` tag, and also revalidates the tag named by `body._type`.

This triggers Next.js ISR revalidation whenever Sanity content changes.

**Verify (never print or inline the secret):** export it into your shell first, e.g. `read -rs SANITY_REVALIDATE_SECRET && export SANITY_REVALIDATE_SECRET`.

```bash
# Wrong header value: must return 401 {"ok":false,"error":"Invalid secret"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  -H 'x-sanity-secret: wrong' -H 'content-type: application/json' \
  -d '{"_type":"event"}' https://beta.saoc.co.za/api/revalidate

# Real secret from the env var: must return {"ok":true,"revalidated":true,"type":"event"}
# The header comes from a printf (a shell builtin) via curl's @file form, so the secret
# never appears in curl's argument list or in `ps`.
curl -s -X POST \
  -H @<(printf 'x-sanity-secret: %s\n' "$SANITY_REVALIDATE_SECRET") \
  -H 'content-type: application/json' \
  -d '{"_type":"event"}' https://beta.saoc.co.za/api/revalidate
```

Then use the webhook's "Attempts" log in Sanity to confirm a real publish returns 200.

---

## 5. Firebase App Hosting — Connect Repository

1. Go to Firebase console → App Hosting → Create backend
2. Connect to GitHub repo `InunuNet/SAOC`
3. Branch: `main` (auto-deploy on push)
4. Region: `europe-west4` (Netherlands — closest to SA with App Hosting GA; see `documents/hosting-research-2026-06-13.md`)
5. Set backend environment secrets (step 2b above)
6. Wait for initial build to complete

---

## 6. DNS Cutover

### 6a. Transfer domain

Transfer `saoc.co.za` to your chosen registrar (Cloudflare Registrar recommended — free management, good DNS editor).

### 6b. Point to Firebase App Hosting

After App Hosting backend is created, Firebase will provide a custom domain setup flow:

1. Firebase console → App Hosting → your backend → Custom domains → Add domain
2. Enter `saoc.co.za` and `www.saoc.co.za`
3. Firebase provides the required DNS records (A/CNAME values — unique to your backend)
4. Add them at your registrar

### 6c. Email DNS records

Follow `docs/email-dns-setup.md` in full — SPF, DKIM, and DMARC are required before the contact form can send from `@saoc.co.za`.

Summary of what to add:
- **SPF:** TXT record on `saoc.co.za`
- **DKIM:** TXT record on `resend._domainkey.saoc.co.za` (Resend provides the value)
- **DMARC:** TXT record on `_dmarc.saoc.co.za`

---

## 7. Post-Launch Verification Checklist

Run these checks once the site is live at `saoc.co.za`:

### Pages
- [ ] `/` — Home page loads, hero section and featured content visible
- [ ] `/about` — About SAOC page loads
- [ ] `/societies` — All 21 societies listed
- [ ] `/societies/[any-slug]` — Individual society page loads
- [ ] `/events` — Events calendar loads
- [ ] `/national-show` — National Show page loads
- [ ] `/judging` — Judging page loads
- [ ] `/contact` — Contact form renders
- [ ] `/sponsors` — Sponsors page loads
- [ ] `/privacy` — Privacy Policy page loads and displays draft-pending-legal-review notice
- [ ] `/terms` — Terms of Use page loads and displays draft-pending-legal-review notice
- [ ] `/refunds` — Refund & Cancellation Policy page loads and displays draft-pending-legal-review notice
- [ ] `/studio` — Sanity Studio loads (admin access only)

### Functional
- [ ] Submit contact form → Resend delivers email to `info@saoc.co.za`
- [ ] Edit a society in `/studio` → page revalidates within 60 seconds
- [ ] Check browser console for errors on each main page

### Performance
- [ ] Run Lighthouse on `/` — target 90+ Performance, 100 Accessibility
- [ ] Cache headers: run `node scripts/checks/cache-headers-probe.mjs --live --mode launched --payments testing` (ISR routes `s-maxage=60`, per-request routes `no-store`, and `/_next/static` chunks `public, max-age=31536000, immutable`). While the beta wall is up only `--mode walled` can pass: every response, static chunks included, is `private, no-store, max-age=0` and never `immutable`.
- [ ] Pre-go-live probe with payments live: after `LIVE_PAYMENTS_ENABLED=true` is deployed, run `node scripts/checks/cache-headers-probe.mjs --live --mode launched --payments live` (needs `BETA_BASIC_AUTH_USER` and `BETA_BASIC_AUTH_PASSWORD`; exits 77 without them). Beyond the cache rows it asserts every HTML 200 route has a `<title>` without the retired `[Testing only, not live]` prefix (F2 removed it everywhere; the check guards against its return), that NOS `/tickets` renders `id="ticket-wosa"`, and that the admin routes answer 307/401 unauthenticated with `no-store`. `--payments testing|live` is required with `--live` (no default; without it the probe prints the usage line and exits 2 before any request), because the shell's environment says nothing about the deployment. The local `--spawn` run reads `LIVE_PAYMENTS_ENABLED` (only `true` is live). Title checks print `SKIP` while payments are in testing mode. A FAIL line carries `status=<observed> expected=<n>` and the raw `cache-control`. The probe never follows redirects and only sends GET. The local `--spawn` run is the only place `SITE_PUBLIC_LAUNCH=true` is set (child process env); never set it on a deployed backend to run this.
- [ ] Verify Google Search Console shows no crawl errors (set up GSC if not already)
- [ ] Submit sitemap to Google: `https://search.google.com/search-console` → Sitemaps → add `https://saoc.co.za/sitemap.xml`

---

## 8. Secretary Handover

Before handing over CMS access to the SAOC secretary:

1. Create a Sanity user account for them (Sanity → Settings → Members → Invite)
2. Assign role: `Editor` (can publish; cannot delete document types)
3. Walk through `docs/secretary-cms-guide.md` with them
4. Test: have them add a test event, confirm it appears on the site

---

## 9. Phase D (Ticketing) — When Ready

Phase D2 (Stripe SA payment gateway) and D4 (ticket buy flow) are implemented but need a live Stripe SA account:

1. Sign up at stripe.com/nz (Stripe SA is under NZ/AU entity)
2. Complete business verification with SAOC non-profit documentation
3. Add Stripe keys to Secret Manager: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
4. Add `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` to `apphosting.yaml` env (safe to inline)
5. Enable the buy-flow pages (currently behind a feature flag — ask InunuNet)
6. Flipping `TICKETING_PAYMENTS_LIVE` also activates the door's test-ticket rejection. Before
   launch, re-issue any legitimate pre-launch tickets (for example comps), since older tickets
   are refused at the door in live mode. Verify one sandbox ticket is refused at the door. See
   [docs/door-reject-test-tickets.md](door-reject-test-tickets.md).
   In the same reviewed commit, move each adapter off the sandbox and flip its flag in
   `lib/payments/sandbox-mode.ts`; until both are false new tickets stay stamped as test. Do not
   backfill `issuedInTestMode` on existing documents. Before launch, cancel the 31 expired
   `reserved` orders and void or purge the 17 sandbox-paid orders and their tickets. After
   deploy, make one real-money minimum purchase, confirm the ticket document has
   `issuedInTestMode: false`, and scan it at the door. Vendor stand orders are out of scope
   (no door path).
   The single go-live commit flips `TICKETING_PAYMENTS_LIVE` and both adapter constants
   (`OZOW_SANDBOX_MODE` and `PAYFAST_SANDBOX_MODE` in `lib/payments/sandbox-mode.ts`). The admin
   toggle `adminSettings/ozowSandboxTestMode` (R0.01 amount override) must be turned off at the
   same deploy: while it is on, every new ticket is stamped as test and refused at the door, even
   with all three constants live.
7. Confirm the active show's dates in Sanity match the real show days before opening; the door
   refuses every ticket outside those dates. See [docs/door-day-aware.md](door-day-aware.md).

---

## Blocked Items (Not Required for Launch)

| Item | Blocker | Notes |
|------|---------|-------|
| Ticketing (D2/D4) | Stripe SA account | See Phase D above |
| National Show Archive page | Design handoff | Scaffold in place |
| Upcoming Show page | Date/venue confirmation | Scaffold in place |
| Header/Footer components | Design handoff | Generic layout in place |
