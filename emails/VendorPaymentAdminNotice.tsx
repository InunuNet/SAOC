import EmailShell, {
  ShellButton,
  ShellDetailRow,
  ShellHeading,
  ShellText,
} from './_shared/EmailShell';

export type VendorPaymentExceptionKind = 'duplicate' | 'unmatched';

interface VendorPaymentAdminNoticeProps {
  businessName: string;
  contactPersonName: string;
  standOrderRef: string;
  reviewUrl: string;
  /** SEC-22 (D6): a confirmed payment that did not settle the stand. Absent = the normal notice. */
  exception?: VendorPaymentExceptionKind | null;
  gatewayPaymentId?: string | null;
  grossAmountCents?: number | null;
  gatewayName?: string | null;
}

const CENTS_PER_RAND = 100;

function formatRand(cents: number): string {
  return `R${(cents / CENTS_PER_RAND).toFixed(2)}`;
}

/**
 * Admin-facing notice, fired when a vendor's stand payment settles as 'paid' (mission
 * vendor-flow-notifications, G1), or, with `exception`, when a gateway-confirmed payment did not
 * settle the stand and needs checking by hand (SEC-22). Chrome: EmailShell family B, NOS header (mission
 * email-shell). Links to the existing flat admin list page, never a per-id detail page -- see the
 * golden README's "The review-link judgement call".
 */
export default function VendorPaymentAdminNotice({
  businessName,
  contactPersonName,
  standOrderRef,
  reviewUrl,
  exception = null,
  gatewayPaymentId = null,
  grossAmountCents = null,
  gatewayName = null,
}: VendorPaymentAdminNoticeProps) {
  if (exception) {
    const dashboard = gatewayName ?? 'payment gateway';
    return (
      <EmailShell family="B" preview="Vendor stand payment needs checking — SAOC">
        <ShellHeading>Vendor Stand Payment Needs Checking</ShellHeading>
        <ShellText>
          {exception === 'duplicate' ? (
            <>
              <strong>{businessName}</strong> ({contactPersonName}) has made a second payment for a
              stand that is already paid.
            </>
          ) : (
            <>
              <strong>{businessName}</strong> ({contactPersonName}) has a payment that did not
              match an open payment attempt, so it was not applied to their stand.
            </>
          )}
        </ShellText>
        <ShellText>
          Check it in the {dashboard} merchant dashboard. Refunds are made by hand.
        </ShellText>
        <ShellDetailRow label="Stand order reference:">{standOrderRef}</ShellDetailRow>
        {gatewayPaymentId ? (
          <ShellDetailRow label="Gateway transaction:">{gatewayPaymentId}</ShellDetailRow>
        ) : null}
        {grossAmountCents !== null ? (
          <ShellDetailRow label="Amount:">{formatRand(grossAmountCents)}</ShellDetailRow>
        ) : null}
        <div style={{ height: '24px' }} />
        <ShellButton href={reviewUrl}>Review vendors</ShellButton>
      </EmailShell>
    );
  }
  return (
    <EmailShell family="B" preview="Vendor stand payment received — SAOC">
      <ShellHeading>Vendor Stand Payment Received</ShellHeading>
      <ShellText>
        <strong>{businessName}</strong> ({contactPersonName}) has paid for their stand at the
        National Orchid Show.
      </ShellText>
      <ShellDetailRow label="Stand order reference:">{standOrderRef}</ShellDetailRow>
      <div style={{ height: '24px' }} />
      <ShellButton href={reviewUrl}>Review vendors</ShellButton>
    </EmailShell>
  );
}
