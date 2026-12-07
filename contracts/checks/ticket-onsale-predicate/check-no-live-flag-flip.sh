#!/bin/sh
# A6 -- payments cannot go live by a code edit. REPAIRED (live-beta-split F4): lib/ticketing-test-mode.ts
# and its TICKETING_PAYMENTS_LIVE constant are gone; the only live switch is the LIVE_PAYMENTS_ENABLED
# environment flag read by paymentModeFor() in lib/deploy-env.ts. Restated for go-live PR #334 (Brad
# merges; before it, these flags had to be absent in apphosting.yaml):
#   1. no source file hard-codes a live mode or assigns the flag true;
#   2. apphosting.yaml declares SITE_PUBLIC_LAUNCH and LIVE_PAYMENTS_ENABLED once each, "true",
#      RUNTIME only, and no TICKETING_PAYMENTS_LIVE or NEXT_PUBLIC_ variant (scripts/checks/go-live-flags.mjs);
#   3. paymentModeFor() really refuses live without the flag (behavioural, real module).
set -e
# `! cmd` is exempt from `set -e` (POSIX), so a match must be tested explicitly or it never fails.
if grep -rnE "LIVE_PAYMENTS_ENABLED[\"']?\s*[:=]\s*[\"']?true|TICKETING_PAYMENTS_LIVE\s*=\s*true" lib app components --include='*.ts' --include='*.tsx'; then
  echo "FAIL A6 source hard-codes a live payments flag"
  exit 1
fi
node scripts/checks/go-live-flags.mjs
OUT=$(/Users/vetus/ai/SAOC/node_modules/.bin/tsx --tsconfig tsconfig.json contracts/checks/ticket-onsale-predicate/a6-payment-mode.mts)
[ "$OUT" = "OK" ] || { echo "FAIL A6 $OUT"; exit 1; }
echo "PASS A6 payments still not live"
