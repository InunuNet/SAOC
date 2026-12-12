import EmailShell, {
  ShellButton,
  ShellCodeBlock,
  ShellHeading,
  ShellLink,
  ShellSubheading,
  ShellText,
} from './_shared/EmailShell';
import { formatRegistrationCodeForReadAloud } from './VendorApprovalConfirmation';

interface VendorFormReopenedProps {
  businessName: string;
  contactPersonName: string;
  registrationCode: string;
  registrationLink: string;
}

/**
 * Vendor-facing email sent when an admin reopens the registration form so the vendor can
 * correct their details. Plain and functional: what it is, the code, the button. No dates,
 * prices or policy. Chrome: EmailShell family B, NOS header, same as the approval email.
 */
export default function VendorFormReopened({
  businessName,
  contactPersonName,
  registrationCode,
  registrationLink,
}: VendorFormReopenedProps) {
  return (
    <EmailShell family="B" preview="Your SAOC vendor registration is open for corrections">
      <ShellHeading>Your registration is open for corrections</ShellHeading>
      <ShellText>Dear {contactPersonName},</ShellText>
      <ShellText>
        The registration form for <strong>{businessName}</strong> has been reopened so you can
        correct your details. Your earlier answers are filled in for you.
      </ShellText>
      <ShellSubheading>Your registration code</ShellSubheading>
      <ShellCodeBlock>{formatRegistrationCodeForReadAloud(registrationCode)}</ShellCodeBlock>
      <ShellText>Press the button below. Your business name and code are filled in for you.</ShellText>
      <ShellText>
        You can send your corrections once. The stand size, tables, chairs and gas equipment
        cannot be changed here; please contact Lee-Ann for those.
      </ShellText>
      <ShellButton href={registrationLink} skipInText>
        Correct my details
      </ShellButton>
      <ShellText>
        <ShellLink href={registrationLink} breakLong>{registrationLink}</ShellLink>
      </ShellText>
    </EmailShell>
  );
}
