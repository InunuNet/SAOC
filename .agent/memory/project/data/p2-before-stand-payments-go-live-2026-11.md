# p2-before-stand-payments-go-live-2026-11

[P2, before stand payments go live] (2026-11-22, same report) Stand orders: stand-payment link is a 30-day non-revocable bearer token with no in-flight refusal (SEC-22). PR #239 merged (1839aff7) already added the issuedInTestMode stamp (SEC-06) and a 10 per 10 min initiate limiter. STILL OPEN, needs a spec (changes what a vendor or admin sees): link lifetime, revocation, in-flight refusal; SAOC rulings N1-N6 of 2026-10-29 apply.
