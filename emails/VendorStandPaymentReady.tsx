import { formatRandForEmail } from '@/lib/vendor-email-money';
import EmailShell, { ShellButton, ShellHeading, ShellText } from './_shared/EmailShell';

interface VendorStandPaymentReadyProps {
  businessName: string;
  contactPersonName: string;
  paymentUrl: string;
  /** Total to pay in rand; omitted when the order cannot be priced (the line is then left out). */
  amount?: number | null;
}

/**
 * M3 (vendor-gated-registration-flow, F28) -- sent as a SECOND, non-blocking post-commit step
 * after the existing approval confirmation email, once a submission's status transitions to
 * 'approved'. Chrome: EmailShell family B (mission email-shell). See
 * contracts/golden/vendor-gated-registration-flow-m3/README.md "Approval triggers the mint".
 */
export default function VendorStandPaymentReady({
  businessName,
  contactPersonName,
  paymentUrl,
  amount,
}: VendorStandPaymentReadyProps) {
  return (
    <EmailShell family="B" preview="Pay for your National Orchid Show stand">
      <ShellHeading>Time to pay for your stand</ShellHeading>
      <ShellText>Dear {contactPersonName},</ShellText>
      <ShellText>
        <strong>{businessName}</strong>&rsquo;s vendor registration for the National Orchid Show has been approved. The next step is to complete payment.
      </ShellText>
      {typeof amount === 'number' ? (
        <ShellText>
          Total to pay: <strong>{formatRandForEmail(amount)}</strong>
        </ShellText>
      ) : null}
      <ShellButton href={paymentUrl}>Pay for your stand</ShellButton>
    </EmailShell>
  );
}
