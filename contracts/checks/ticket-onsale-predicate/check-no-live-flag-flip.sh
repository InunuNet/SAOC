#!/bin/sh
# A6 -- TICKETING_PAYMENTS_LIVE is the reviewed go-live literal (true), defined once, and no env
# or config override reads it. All three go-live constants must agree: ticketing live, and both
# payment adapters out of the sandbox, or the door rejects every real ticket.
set -e
grep -q '^const TICKETING_PAYMENTS_LIVE = true;$' lib/ticketing-test-mode.ts
[ "$(grep -rn "TICKETING_PAYMENTS_LIVE\s*=" lib app components --include='*.ts' --include='*.tsx' | wc -l | tr -d ' ')" = "1" ]
! grep -rn "process.env.*TICKETING_PAYMENTS_LIVE" lib app components --include='*.ts' --include='*.tsx'
grep -q '^export const OZOW_SANDBOX_MODE = false;$' lib/payments/sandbox-mode.ts
grep -q '^export const PAYFAST_SANDBOX_MODE = false;$' lib/payments/sandbox-mode.ts
! grep -q "variable: SITE_PUBLIC_LAUNCH" apphosting.yaml
echo "PASS A6 payments live, all three constants agree"
