# Ozow account swap (test mode)

SAOC has its own Ozow merchant account. This runbook moves the app from the old test credentials
to the SAOC account's three values. The three values are named `OZOW_SITE_CODE`,
`OZOW_PRIVATE_KEY`, `OZOW_API_KEY` (renamed from `OZOW_SANDBOX_*` in the go-live commit). The steps
below prove the credentials; the "Go-live flip (1 Dec)" section at the end covers the flip itself.

A pasted credential that carries a trailing newline, quotes or spaces fails to authenticate (see
`docs/secret-corruption-incidents.md`). Every step below that writes a value is followed by a
step that proves it.

## Steps

1. **Local env.** Put the three values in an env file as exactly one `NAME=value` line each, LF
   line endings, no UTF-8 BOM at the start of the file, no `export`, no quotes, no spaces, no `#`,
   and only the ASCII characters `A-Z a-z 0-9 -` (invisible or non-ASCII characters such as a
   non-breaking space are refused)
   (Ozow documents no issued character set; the SAOC values are 11, 32 and 32 characters, so this
   is the conservative choice). The push script refuses anything else and names the key and the
   character class, never the value. Locally `lib/secrets.ts` reads the same names from
   `process.env`.

2. **Probe (standalone, optional).** From the repo root:

   ```bash
   pnpm exec tsx --env-file=.env.local scripts/ops/ozow-credential-probe.mts
   ```

   Caution: `--env-file` does not override a variable already exported in your shell, and Node's
   parser trims quotes and treats an unquoted `#` as a comment, so a standalone run can test
   different values from the file. Step 3's `--dry-run` runs the probe on exactly the values the
   push would write, so prefer that.

   The probe checks the shape of each value, proves the API key and site code against Ozow's
   transaction-status endpoint, then proves the private key by posting a signed minimum-amount
   `IsTest=true` request that is never paid. It prints lengths, HTTP statuses and Ozow's response
   text, never a value. Exit codes: 0 all pass, 1 any fail, 3 inconclusive. Observed Ozow behaviour:

   - Status endpoint: HTTP 404 "No transactions found" for a valid key and unknown reference;
     HTTP 401 "API key is invalid." for a bad key. PASS needs 404 (or 200) for the real key and
     401 for the control. A real 401/403 is FAIL. Any other status pair is INCONCLUSIVE.
   - Hosted page: a correct hash lands on `/<guid>/secure/`, a wrong hash on `/request-error`.
     PASS needs the correct hash not on `/request-error` and the wrong hash on it.
   - The probe may leave an abandoned test transaction in the Ozow merchant admin. Ignore it.

3. **Bundle push.** Deployed, the three values live inside the `SAOC_PAYMENT_SECRETS` JSON secret
   (`docs/secret-bundles.md`). Run this yourself in a terminal logged in to `firebase` and
   `gcloud` for project `saoc-webapp` (needs `pnpm install` for tsx):

   ```bash
   scripts/ops/push-ozow-keys-to-bundle.sh --dry-run .env.local   # probe + read-only merge summary
   scripts/ops/push-ozow-keys-to-bundle.sh .env.local             # asks you to type a phrase
   ```

   The script parses the file strictly, then runs the probe against exactly those three values
   (passed to the probe's environment, overriding anything exported in your shell) and stops
   unless the probe exits 0, before touching Secret Manager. `--dry-run` also runs the probe (real
   calls to Ozow, possibly one abandoned test transaction) and then stops before any write. A
   real run replaces only the three keys (the PayFast keys are untouched), sets the bundle exactly
   once, re-reads it and compares a sha256 per key, then destroys the previous version so one
   enabled version remains. It never destroys without a passed verification.

   If it is interrupted or fails after the set, it prints what is known, what is unknown, and the
   read-only `gcloud secrets versions list` command to check state, plus the `destroy` command
   if one is needed. Do not re-run it until you have listed versions; it refuses to start with
   two enabled versions.

   The script never prints the output of the firebase calls that carry or return the bundle
   (`secrets:access`, `secrets:set`). On a failure of one of them it prints the step and the
   tool's exit code only. To see why, run the read-only checks it names yourself.

   Where secrets can touch disk: the firebase CLI logs the decoded bundle to `firebase-debug.log`
   in its working directory. The script therefore runs every `firebase` and `gcloud` call from a
   private temp directory with `DEBUG` removed, overwrites and deletes that directory on every
   exit path, and warns (path only) if a `firebase-debug*.log` appears in the directory you ran
   it from. gcloud runs with file logging off; it only lists and destroys versions and never
   handles a secret payload. A killed shell (SIGKILL) cannot clean up; check for leftover
   `tmp.*` directories in that case.

4. **Redeploy.** App Hosting resolves secrets when a revision is created, so the running backend
   keeps the old values until a new rollout. The script prints the command; confirm the backend
   id first:

   ```bash
   firebase apphosting:backends:list --project saoc-webapp
   firebase apphosting:rollouts:create saoc-prod --project saoc-webapp --git-branch main --force
   ```

5. **Test-mode checkout on beta.** On `https://beta.saoc.co.za` run one ticket purchase through
   Ozow in test mode and let it complete. Confirm the order reaches paid, which proves the private
   key (hash on the notification) and the API key (status confirmation) end to end. If the order
   stays unpaid, check the application logs for `[payments/ozow]` lines.

## Go-live flip (1 Dec)

The code change is one reviewed commit (branch `feat/payments-go-live-flip`): `TICKETING_PAYMENTS_LIVE`
in `lib/ticketing-test-mode.ts`, and `OZOW_SANDBOX_MODE` and `PAYFAST_SANDBOX_MODE` in
`lib/payments/sandbox-mode.ts`, all flipped together; Ozow sends `IsTest=false`; PayFast refuses
every hand-off (`readiness('initiate')` is not-configured, the gateway setting route returns 400 for
`payfast`); the Ozow key names lose `SANDBOX`. Run these in order.

1. **Key names in the bundle.** No Secret Manager secret is renamed and `apphosting.yaml` binds the
   same single secret. The change is three JSON keys inside the `SAOC_PAYMENT_SECRETS` bundle:

   | Old key (keep for rollback) | New key (add before the merge) |
   |---|---|
   | `OZOW_SANDBOX_SITE_CODE` | `OZOW_SITE_CODE` |
   | `OZOW_SANDBOX_PRIVATE_KEY` | `OZOW_PRIVATE_KEY` |
   | `OZOW_SANDBOX_API_KEY` | `OZOW_API_KEY` |

   Put the live values (or, if Ozow issues the same values for live, the current ones) in an env
   file under the NEW names, then run steps 1 to 3 above:

   ```bash
   scripts/ops/push-ozow-keys-to-bundle.sh --dry-run .env.local
   scripts/ops/push-ozow-keys-to-bundle.sh .env.local
   ```

   The push replaces only the three new keys and leaves the old `OZOW_SANDBOX_*` keys in the
   bundle. Do this BEFORE the merge: code that ships without the new keys fails closed (checkout
   refuses before reserving seats, via `readiness('initiate')`).

2. **Merge.** Merge `feat/payments-go-live-flip` to `main` (Brad decides when).

3. **Rollout.** Values resolve when a revision is created:

   ```bash
   firebase apphosting:rollouts:create saoc-prod --project saoc-webapp --git-branch main --force
   ```

   Confirm in `/admin/payments` that Ozow is the active gateway. While live the R0.01 toggle is
   ignored by checkout (a stored `true` logs a server warning and the full price is charged) and the
   settings route refuses to switch it on.

4. **One controlled live purchase, smallest real amount.** Buy the cheapest real ticket on the
   live site with a card or bank account you control, and let it complete. The order must reach
   paid and the ticket PDF carries no "Testing only" watermark. The R0.01 toggle cannot be used for this: while live it is
   ignored, so there is no cheaper test than the cheapest real ticket.

5. **One door scan.** Scan the step 4 ticket at check-in: it must be admitted. Then scan a ticket
   created while the toggle was on (or any pre-flip test ticket): it must be refused.

6. **Refund.** Refund the step 4 payment from the Ozow merchant admin (the adapter declares refunds
   unsupported). Mark the order refunded and the position cancelled in `/admin`.

7. **Test-data purge, sparing real comps.** Purge only records that are test-stamped AND not comps.
   A record is test-stamped when `issuedInTestMode` is not literal `false` (true, missing or any other
   value), or when `expectedGatewayAmount` is `0.01` (the R0.01 sandbox amount); an explicit `false`
   always wins (`isTestEvidence()` in `scripts/ops/purge-select.mts`). A real comp is told apart by its
   position's `compedBy` field: comps are written by `app/api/admin/tickets/comp/route.ts` through
   `createOrderWithPosition`, which sets `compedBy` to the issuing staff email (sandbox purchases
   leave it `null`). Comps issued BEFORE the flip carry `issuedInTestMode: true`, so the door refuses
   them after the flip even though they are real: list every position with a non-null `compedBy`, keep
   it out of the purge, and re-issue each legitimate comp from `/admin` after the flip (see
   `docs/launch-checklist.md` item 6). Comps issued after the flip carry `false` and need nothing.
   Move purged records to Trash, never hard delete, and keep the step 4 order until the refund
   settles.

8. **Rollback.** Do these in order.
   1. Pause sales first: set the national show tickets off sale (or wait out the 30-minute hold on
      every order still `reserved`), so no new live checkout starts during the revert.
   2. Revert the merge commit on `main` and run the rollout again. The old `OZOW_SANDBOX_*` keys are
      still in the bundle. The revert restores `IsTest=true`, the "Testing only" treatment and
      PayFast. Run `scripts/ops/push-ozow-keys-to-bundle.sh` from the flip branch checkout only:
      `main`'s copy pushes the old key names.
   3. Reconcile in-flight orders. List orders still `reserved` that were created before the revert,
      compare them with the Ozow merchant admin, and settle or refund each one by hand. The reverted
      code verifies notifications against the `OZOW_SANDBOX_*` keys.
   4. **Condition:** this only settles in-flight live payments if the live and sandbox Ozow values
      (site code, private key, API key) are IDENTICAL. If Ozow issued different live values, a payment
      started on live keys fails `signature-mismatch` on the reverted code: the buyer is charged and the
      order never settles, so step 3 is mandatory and the refund is manual. Live-stamped tickets keep
      `issuedInTestMode: false`; the reverted door is not in live mode, so it admits every ticket again.
   5. Remove the old keys only after a clean live week.
