import { VendorBooleanRadioField } from '@/components/vendors/VendorBooleanRadioField';
import { VendorFormField } from '@/components/vendors/VendorFormField';
import {
  addPlantRow,
  removePlantRow,
  type PlantEntryFormPlant,
} from '@/lib/plant-entry-form-validation';
import { PLANT_ENTRY_FIELD_MAX_LENGTHS, PLANT_ENTRY_MAX_PLANTS } from '@/lib/plant-entry';
import { PLANT_ENTRY_LABELS } from '@/lib/plant-entry-copy';

// Repeating plant lines, built on the vendor equipment table's row pattern
// (components/vendors/VendorElectricalEquipmentTable.tsx): one bordered block per line, a
// remove button under each, an add button after the last. Her four plant labels come from the
// copy module. No identifier is shown here: plant IDs are issued by the server on submit and
// shown only in the success view, so removing a line can never leave a stale number on screen.
interface PlantEntryPlantRowsProps {
  rows: PlantEntryFormPlant[];
  onChange: (rows: PlantEntryFormPlant[]) => void;
  disabled: boolean;
  errorFor: (key: string) => string | undefined;
}

// Her "Choose yes/No" is an instruction, not a label: the choice is the vendor form's Yes/No pair.
const YES_NO_OPTIONS = [
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

const REMOVE_LABEL = 'Remove row';
// GAP: no existing string for adding a plant line; follows the vendor table's "Add equipment row".
const ADD_LABEL = 'Add plant row';

const headingClass = 'font-serif font-normal text-[20px] text-ink';
const buttonClass =
  'rounded-sm border border-rule bg-ivory px-3 py-1.5 font-sans text-[13px] font-medium text-ink transition-colors hover:bg-bone focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:cursor-not-allowed disabled:opacity-50';

export function PlantEntryPlantRows({ rows, onChange, disabled, errorFor }: PlantEntryPlantRowsProps) {
  function updateRow(index: number, patch: Partial<PlantEntryFormPlant>) {
    onChange(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  }

  return (
    <div className="space-y-5">
      <h2 className={headingClass}>{PLANT_ENTRY_LABELS.plantGroup}</h2>
      {rows.map((row, index) => {
        const key = (field: string) => `plants.${index}.${field}`;
        return (
          <div
            key={index}
            role="group"
            aria-label={`${PLANT_ENTRY_LABELS.plantGroup} ${index + 1}`}
            className="space-y-4 border border-rule-soft p-3"
          >
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <VendorFormField
                fieldKey={`plants-${index}-plantName`}
                label={PLANT_ENTRY_LABELS.plantName}
                htmlType="text"
                value={row.plantName}
                onChange={(value) => updateRow(index, { plantName: value })}
                disabled={disabled}
                required
                maxLength={PLANT_ENTRY_FIELD_MAX_LENGTHS.plantName}
                showRequirement
                error={errorFor(key('plantName'))}
              />
              <VendorFormField
                fieldKey={`plants-${index}-classNumber`}
                label={PLANT_ENTRY_LABELS.classNumber}
                htmlType="text"
                value={row.classNumber}
                onChange={(value) => updateRow(index, { classNumber: value })}
                disabled={disabled}
                required
                maxLength={PLANT_ENTRY_FIELD_MAX_LENGTHS.classNumber}
                showRequirement
                error={errorFor(key('classNumber'))}
              />
            </div>
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <VendorBooleanRadioField
                fieldKey={`plants-${index}-nationalShowJudging`}
                label={PLANT_ENTRY_LABELS.nationalShowJudging}
                options={YES_NO_OPTIONS}
                value={row.nationalShowJudging}
                onChange={(value) => updateRow(index, { nationalShowJudging: value === 'true' ? 'true' : 'false' })}
                disabled={disabled}
                required
                error={errorFor(key('nationalShowJudging'))}
              />
              <VendorBooleanRadioField
                fieldKey={`plants-${index}-saocJudging`}
                label={PLANT_ENTRY_LABELS.saocJudging}
                options={YES_NO_OPTIONS}
                value={row.saocJudging}
                onChange={(value) => updateRow(index, { saocJudging: value === 'true' ? 'true' : 'false' })}
                disabled={disabled}
                required
                error={errorFor(key('saocJudging'))}
              />
            </div>
            {rows.length > 1 ? (
              <button
                type="button"
                onClick={() => onChange(removePlantRow(rows, index))}
                disabled={disabled}
                className={buttonClass}
              >
                {REMOVE_LABEL}
              </button>
            ) : null}
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => onChange(addPlantRow(rows))}
        disabled={disabled || rows.length >= PLANT_ENTRY_MAX_PLANTS}
        className={buttonClass}
      >
        {ADD_LABEL}
      </button>
    </div>
  );
}
