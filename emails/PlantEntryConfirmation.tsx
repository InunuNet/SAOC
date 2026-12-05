import EmailShell, {
  ShellDetailRow,
  ShellHeading,
  ShellRule,
  ShellSubheading,
  ShellText,
} from './_shared/EmailShell';
import {
  PLANT_ENTRY_DECLARATION,
  PLANT_ENTRY_EMAIL_HEADING,
  PLANT_ENTRY_LABELS,
  PLANT_ENTRY_TERMS,
  PLANT_ENTRY_TERMS_HEADING,
} from '@/lib/plant-entry-copy';

export interface PlantEntryConfirmationPlant {
  plantName: string;
  classNumber: string;
  nationalShowJudging: boolean;
  saocJudging: boolean;
  plantId: string;
}

export interface PlantEntryConfirmationProps {
  name: string;
  surname: string;
  societyName: string;
  contactCell: string;
  email: string;
  growerCode: string;
  plants: readonly PlantEntryConfirmationPlant[];
}

const YES = 'Yes';
const NO = 'No';

function yesNo(value: boolean): string {
  return value ? YES : NO;
}

/**
 * The form as data (spec section 1): her heading, her field labels with the grower's answers, the
 * grower code and plant IDs, and her terms and declaration, all from lib/plant-entry-copy.ts.
 * Chrome: EmailShell family B. The only house line is the "Dear ..." greeting the vendor emails use.
 */
export default function PlantEntryConfirmation({
  name,
  surname,
  societyName,
  contactCell,
  email,
  growerCode,
  plants,
}: PlantEntryConfirmationProps) {
  const labels = PLANT_ENTRY_LABELS;
  return (
    <EmailShell family="B" preview={PLANT_ENTRY_EMAIL_HEADING}>
      <ShellHeading>{PLANT_ENTRY_EMAIL_HEADING}</ShellHeading>
      <ShellText>Dear {name},</ShellText>
      <ShellSubheading>{labels.growerGroup}</ShellSubheading>
      <ShellDetailRow label={`${labels.name}:`}>{name}</ShellDetailRow>
      <ShellDetailRow label={`${labels.surname}:`}>{surname}</ShellDetailRow>
      <ShellDetailRow label={`${labels.societyName}:`}>{societyName}</ShellDetailRow>
      <ShellDetailRow label={`${labels.contactCell}:`}>{contactCell}</ShellDetailRow>
      <ShellDetailRow label={`${labels.email}:`}>{email}</ShellDetailRow>
      <ShellDetailRow label={`${labels.growerCode}:`}>
        <strong>{growerCode}</strong>
      </ShellDetailRow>
      <div style={{ height: '24px' }} />
      <ShellSubheading>{labels.plantGroup}</ShellSubheading>
      {plants.map((plant) => (
        <div key={plant.plantId}>
          <ShellDetailRow label={`${labels.plantId}:`}>
            <strong>{plant.plantId}</strong>
          </ShellDetailRow>
          <ShellDetailRow label={`${labels.plantName}:`}>{plant.plantName}</ShellDetailRow>
          <ShellDetailRow label={`${labels.classNumber}:`}>{plant.classNumber}</ShellDetailRow>
          <ShellDetailRow label={`${labels.nationalShowJudging}:`}>
            {yesNo(plant.nationalShowJudging)}
          </ShellDetailRow>
          <ShellDetailRow label={`${labels.saocJudging}:`}>{yesNo(plant.saocJudging)}</ShellDetailRow>
          <div style={{ height: '16px' }} />
        </div>
      ))}
      <ShellRule />
      <ShellSubheading>{PLANT_ENTRY_TERMS_HEADING}</ShellSubheading>
      {PLANT_ENTRY_TERMS.map((term) => (
        <div key={term.number}>
          <ShellText size="small">
            {term.number}. {term.text}
          </ShellText>
          {term.paragraphs?.map((paragraph) => (
            <ShellText key={paragraph} size="small">
              {paragraph}
            </ShellText>
          ))}
          {term.bullets?.map((bullet) => (
            <ShellText key={bullet} size="small">
              • {bullet}
            </ShellText>
          ))}
          {term.closing?.map((paragraph) => (
            <ShellText key={paragraph} size="small">
              {paragraph}
            </ShellText>
          ))}
        </div>
      ))}
      <ShellText size="small">{PLANT_ENTRY_DECLARATION}</ShellText>
    </EmailShell>
  );
}
