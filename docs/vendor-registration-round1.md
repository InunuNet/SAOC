# Vendor registration, round 1

## F2: automatic stand payment link on submit

A full vendor registration submit now approves itself and sends the vendor their stand payment link. Only the initial application (the short form) still needs admin approval (Brad, 9 Dec 2026).

### What POST /api/vendors/register does

1. The single-use registration token is claimed (unchanged). This is the idempotency guard: a replayed request is refused before the handler runs, so a vendor never gets two links from one registration.
2. The handler validates, then allocates the submission id (`allocateSubmissionId`).
3. It mints the stand payment link for that id (`issuePaymentLink`, SEC-22 record plus URL). An unset `VENDOR_STAND_PAYMENT_TOKEN_SECRET`, or a throwing mint, gives no link; the submission is still saved.
4. One `create()` writes the submission with `status: 'approved'`, `approvalSource: 'automatic-on-submit'`, `approvedAt: now` and the link record. The link is recorded before it is emailed.
5. After the commit, in order: confirmation email, payment-link email, admin notice. Each is wrapped in `deliverConfirmationEmailAfterCommit`, so none can change the 201 response.
6. If no link email went out (no link, or the send failed), `standPaymentLinkEmailFailedAt` is set on the submission and the admin table shows "Payment link email not sent".

No retries happen inside the request. Recovery is the admin "Get new payment link" action (resend route), which mints a new link, emails it and clears `standPaymentLinkEmailFailedAt`. Status, resend and revoke remain available in admin.

### Fields added to `vendorSubmissions`

| Field | Meaning |
|-------|---------|
| `approvalSource` | `'automatic-on-submit'` for this flow; absent on admin-approved rows |
| `approvedAt` | When the automatic approval was written |
| `standPaymentLinkEmailFailedAt` | Set when the payment link email was not sent; cleared by "Get new payment link" |

### Checks changed or updated

- `lib/vendor-registration-handler.test.ts` (new, L1 to L8 plus ordering cases), in the CI step "Vendor registration steps".
- Updated for the new handler deps and `status: 'approved'`: `vendor-f4-submissions-model/check-full-round-trip.mjs`, `check-status-cannot-be-forged.mjs`; `vendor-f5-register-route/check-commit-before-email.mjs`, `check-no-pii-in-logs.mjs`, `check-rate-limit-shields-write.mjs`, `check-zero-authorization-meaning.mjs`; `vendor-gated-registration-flow-m2/check-vendor-category-other-not-persisted.mjs` (also repaired its stale phone fixtures); `vendor-photo-resume/check-static-wiring.mjs`.
- Not run (needs a dev server or browser): `vendor-form-client-validation-gate-f1/check-valid-submit-posts.mjs` and `vendor-f5-register-route/check-env-scrub-effective.mjs`.
- Known failing before this change and out of F2's scope: `vendor-photos-optional/check-photo-count-rule.mjs` (its fixture paths are not owned-path shaped).
