import { VendorCheckboxField } from '@/components/vendors/VendorCheckboxField';
import type { PlantEntryFormValues } from '@/lib/plant-entry-form-validation';
import {
  PLANT_ENTRY_DECLARATION,
  PLANT_ENTRY_TERMS,
  PLANT_ENTRY_TERMS_HEADING,
} from '@/lib/plant-entry-copy';

// Her terms 1 to 10 in full, from the copy module the Plant Entry page also renders, so the two
// cannot drift. The tick box she marked on terms 4, 5 and 8 sits in that term's list item and is
// labelled with the term's own sentence; the declaration box follows the list. Her bracketed
// instructions and "For Developer" lines are not in the copy module and so never appear here.
type AcceptKey = 'diseaseRemoval' | 'lateEntries' | 'collection' | 'declaration';

interface PlantEntryTermsProps {
  values: Pick<PlantEntryFormValues, AcceptKey>;
  onChange: (key: AcceptKey, value: boolean) => void;
  disabled: boolean;
  errorFor: (key: string) => string | undefined;
}

const termsClass =
  'list-decimal space-y-2 pl-5 font-sans text-[14.5px] leading-relaxed text-ink/90';

export function PlantEntryTerms({ values, onChange, disabled, errorFor }: PlantEntryTermsProps) {
  return (
    <div className="space-y-5">
      <h2 className="font-serif font-normal text-[20px] text-ink">{PLANT_ENTRY_TERMS_HEADING}</h2>
      <ol className={termsClass}>
        {PLANT_ENTRY_TERMS.map((term) => {
          const accepts = term.accepts;
          return (
          <li key={term.number} className="space-y-2">
            {accepts ? (
              <VendorCheckboxField
                fieldKey={accepts}
                label={term.text}
                value={values[accepts]}
                onChange={(value) => onChange(accepts, value)}
                disabled={disabled}
                required
                alignTop
                error={errorFor(accepts)}
              />
            ) : (
              <p>{term.text}</p>
            )}
            {term.paragraphs?.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
            {term.bullets ? (
              <ul className="list-disc pl-5 space-y-2">
                {term.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
              </ul>
            ) : null}
            {term.closing?.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
          </li>
          );
        })}
      </ol>
      <VendorCheckboxField
        fieldKey="declaration"
        label={PLANT_ENTRY_DECLARATION}
        value={values.declaration}
        onChange={(value) => onChange('declaration', value)}
        disabled={disabled}
        required
        alignTop
        error={errorFor('declaration')}
      />
    </div>
  );
}
