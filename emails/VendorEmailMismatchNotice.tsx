import EmailShell, { ShellHeading, ShellText } from './_shared/EmailShell';

interface VendorEmailMismatchNoticeProps {
  businessName: string;
  maskedRegistrationEmail: string;
}

/**
 * Sent to the address on the vendor's application when the full registration was completed with
 * a different email. Chrome: EmailShell family B, same as the other vendor notices.
 */
export default function VendorEmailMismatchNotice({
  businessName,
  maskedRegistrationEmail,
}: VendorEmailMismatchNoticeProps) {
  return (
    <EmailShell family="B" preview="Your vendor registration was completed with a different email — SAOC">
      <ShellHeading>Vendor registration completed with a different email</ShellHeading>
      <ShellText>
        The registration for <strong>{businessName}</strong> at the National Orchid Show was
        completed using a different email address ({maskedRegistrationEmail}).
      </ShellText>
      <ShellText>
        If this was you, no action is needed. If not, please contact Lee-Ann.
      </ShellText>
    </EmailShell>
  );
}
