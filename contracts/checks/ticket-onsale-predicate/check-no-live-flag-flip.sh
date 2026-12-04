#!/bin/sh
# A6 -- payments are still not live by default. REPAIRED (live-beta-split F4): lib/ticketing-test-mode.ts
# and its TICKETING_PAYMENTS_LIVE constant are gone; the only live switch is the LIVE_PAYMENTS_ENABLED
# environment flag read by paymentModeFor() in lib/deploy-env.ts. Same protection, restated:
#   1. no source file hard-codes a live mode or assigns the flag true;
#   2. the deployment config does not set the flag or SITE_PUBLIC_LAUNCH;
#   3. paymentModeFor() really refuses live without the flag (behavioural, real module).
set -e
! grep -rnE "LIVE_PAYMENTS_ENABLED[\"']?\s*[:=]\s*[\"']?true|TICKETING_PAYMENTS_LIVE\s*=\s*true" lib app components --include='*.ts' --include='*.tsx'
! grep -q "variable: SITE_PUBLIC_LAUNCH" apphosting.yaml
! grep -q "variable: LIVE_PAYMENTS_ENABLED" apphosting.yaml
OUT=$(/Users/vetus/ai/SAOC/node_modules/.bin/tsx --tsconfig tsconfig.json contracts/checks/ticket-onsale-predicate/a6-payment-mode.mts)
[ "$OUT" = "OK" ] || { echo "FAIL A6 $OUT"; exit 1; }
echo "PASS A6 payments still not live"
