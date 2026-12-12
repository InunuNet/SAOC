import type { VendorSubmission } from '@/types/index';

/**
 * Vendor register round 1 (F2): admin wording for a registration that was approved when it was
 * submitted, and for a payment-link email that did not go out. Pure; no Firestore, no clock.
 */

/** Shown next to the status of a submission whose approvalSource is 'automatic-on-submit'. */
export const AUTO_APPROVED_LABEL = 'Approved automatically';

/** Shown beside "Get new payment link" when the automatic link email was not sent. */
export const PAYMENT_LINK_EMAIL_NOT_SENT_LABEL = 'Payment link email not sent';

/** Shown beside the status when the registration email differs from the application's. */
export const EMAIL_DIFFERS_LABEL = 'Email differs from application';

type AutoApprovalFields = Pick<
  VendorSubmission,
  'status' | 'approvalSource' | 'standPaymentLinkEmailFailedAt'
>;

export function isAutoApproved(submission: AutoApprovalFields): boolean {
  return submission.status === 'approved' && submission.approvalSource === 'automatic-on-submit';
}

/** The row with the failed-email flag cleared when `row.id` is `id`; any other row unchanged. */
export function withPaymentLinkEmailCleared<T extends AutoApprovalFields & { id: string }>(
  row: T,
  id: string,
): T {
  if (row.id !== id || !row.standPaymentLinkEmailFailedAt) return row;
  return { ...row, standPaymentLinkEmailFailedAt: null };
}

/** True when the flag is set (a Date once serialised) and the submission is still approved. */
export function paymentLinkEmailNotSent(submission: AutoApprovalFields): boolean {
  return (
    submission.status === 'approved' &&
    submission.standPaymentLinkEmailFailedAt !== undefined &&
    submission.standPaymentLinkEmailFailedAt !== null
  );
}
