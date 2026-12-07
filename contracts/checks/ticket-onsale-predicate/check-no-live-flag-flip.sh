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
# `! cmd` is exempt from `set -e` (POSIX), so grep's exit code is captured explicitly:
# 0 = violation found (fail 1), 1 = clean, anything else (unreadable/missing path) = check error (2).
for dir in lib app components; do
  [ -d "$dir" ] || { echo "ERROR A6 scanned directory missing: $dir"; exit 2; }
done
rc=0
grep -rnE "LIVE_PAYMENTS_ENABLED[\"']?\s*[:=]\s*[\"']?true|TICKETING_PAYMENTS_LIVE\s*=\s*true" lib app components --include='*.ts' --include='*.tsx' || rc=$?
case "$rc" in
  0) echo "FAIL A6 source hard-codes a live payments flag"; exit 1 ;;
  1) ;;
  *) echo "ERROR A6 grep failed with exit $rc (unreadable or missing path); check cannot pass"; exit 2 ;;
esac
node scripts/checks/go-live-flags.mjs
OUT=$(/Users/vetus/ai/SAOC/node_modules/.bin/tsx --tsconfig tsconfig.json contracts/checks/ticket-onsale-predicate/a6-payment-mode.mts)
[ "$OUT" = "OK" ] || { echo "FAIL A6 $OUT"; exit 1; }
echo "PASS A6 payments still not live"
