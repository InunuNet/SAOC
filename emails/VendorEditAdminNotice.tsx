import EmailShell, {
  ShellButton,
  ShellDetailRow,
  ShellHeading,
  ShellText,
} from './_shared/EmailShell';

interface VendorEditAdminNoticeProps {
  businessName: string;
  vendorSubmissionId: string;
  /** Plain-language field names, never the values. */
  changedFieldLabels: string[];
  reviewUrl: string;
}

/** Admin-facing notice: a vendor corrected their registration after it was reopened. Lists
 *  which fields changed, never what they changed to. */
export default function VendorEditAdminNotice({
  businessName,
  vendorSubmissionId,
  changedFieldLabels,
  reviewUrl,
}: VendorEditAdminNoticeProps) {
  return (
    <EmailShell family="B" preview={`${businessName} updated their registration — SAOC`}>
      <ShellHeading>Vendor Registration Updated</ShellHeading>
      <ShellText>
        <strong>{businessName}</strong> corrected their vendor registration.
      </ShellText>
      <ShellDetailRow label="Changed:">{changedFieldLabels.join(', ')}</ShellDetailRow>
      <ShellDetailRow label="Vendor submission ID:">{vendorSubmissionId}</ShellDetailRow>
      <div style={{ height: '24px' }} />
      <ShellButton href={reviewUrl}>Open this registration</ShellButton>
    </EmailShell>
  );
}
