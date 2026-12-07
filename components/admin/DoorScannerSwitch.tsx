import { BUTTON_PRIMARY, BUTTON_SECONDARY } from '@/components/admin/tokens';

interface DoorScannerSwitchProps {
  on: boolean;
  saving: boolean;
  onLabel: string;
  offLabel: string;
  onChange: (next: boolean) => void;
}

/** The selected option takes the primary treatment, the other the outline treatment. */
function optionClass(selected: boolean): string {
  return selected ? BUTTON_PRIMARY : BUTTON_SECONDARY;
}

/** On/Off buttons whose colour and aria-pressed follow the current door scanner setting. */
export function DoorScannerSwitch({
  on,
  saving,
  onLabel,
  offLabel,
  onChange,
}: DoorScannerSwitchProps) {
  return (
    <>
      <button
        type="button"
        aria-pressed={on}
        disabled={saving}
        onClick={() => onChange(true)}
        className={optionClass(on)}
      >
        {onLabel}
      </button>
      <button
        type="button"
        aria-pressed={!on}
        disabled={saving}
        onClick={() => {
          if (on) onChange(false);
        }}
        className={optionClass(!on)}
      >
        {offLabel}
      </button>
    </>
  );
}
