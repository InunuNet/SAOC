import EmailShell, { ShellDetailRow, ShellHeading } from './_shared/EmailShell';
import { PLANT_ENTRY_EMAIL_HEADING, PLANT_ENTRY_LABELS } from '@/lib/plant-entry-copy';

interface PlantEntryAdminNoticeProps {
  growerCode: string;
}

/**
 * Admin-facing notice, fired when a plant entry form is submitted. Carries the entry id (the
 * grower code) only, never a name, phone number or email address. Chrome: EmailShell family C.
 * No review link yet: the admin register is a later feature.
 */
export default function PlantEntryAdminNotice({ growerCode }: PlantEntryAdminNoticeProps) {
  return (
    <EmailShell family="C" preview={PLANT_ENTRY_EMAIL_HEADING}>
      <ShellHeading>{PLANT_ENTRY_EMAIL_HEADING}</ShellHeading>
      <ShellDetailRow label={`${PLANT_ENTRY_LABELS.growerCode}:`}>{growerCode}</ShellDetailRow>
    </EmailShell>
  );
}
