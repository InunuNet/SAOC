import EmailShell, {
  ShellButton,
  ShellDetailRow,
  ShellHeading,
  ShellText,
} from './_shared/EmailShell';

interface VendorSubmissionAdminNoticeProps {
  businessName: string;
  contactPersonName: string;
  vendorSubmissionId: string;
  reviewUrl: string;
  emailMismatch?: boolean;
}

/** The one extra line shown to the office when the registration email differs. */
export const ADMIN_EMAIL_MISMATCH_LINE =
  'The email used for this registration differs from the one on the vendor’s application.';

/**
 * Admin-facing notice, fired when a full vendor registration is submitted (mission
 * vendor-flow-notifications, G1). Chrome: EmailShell family B, NOS header (mission email-shell). Links to
 * the existing flat admin list page, never a per-id detail page -- see the golden README's
 * "The review-link judgement call".
 */
export default function VendorSubmissionAdminNotice({
  businessName,
  contactPersonName,
  vendorSubmissionId,
  reviewUrl,
  emailMismatch = false,
}: VendorSubmissionAdminNoticeProps) {
  return (
    <EmailShell family="B" preview="New vendor registration submitted — SAOC">
      <ShellHeading>New Vendor Registration Submitted</ShellHeading>
      <ShellText>
        <strong>{businessName}</strong> ({contactPersonName}) has submitted a full vendor
        registration for the National Orchid Show.
      </ShellText>
      {emailMismatch && <ShellText>{ADMIN_EMAIL_MISMATCH_LINE}</ShellText>}
      <ShellDetailRow label="Vendor submission ID:">{vendorSubmissionId}</ShellDetailRow>
      <div style={{ height: '24px' }} />
      <ShellButton href={reviewUrl}>Review vendor registrations</ShellButton>
    </EmailShell>
  );
}
