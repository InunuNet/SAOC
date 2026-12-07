import { BUTTON_PRIMARY, BUTTON_SECONDARY } from '@/components/admin/tokens';

interface DoorScannerSwitchProps {
  on: boolean;
  saving: boolean;
  onLabel: string;
  offLabel: string;
  onChange: (next: boolean) => void;
}

/** The selected button is disabled (it is the current state) but keeps its full colour. */
const SELECTED_FULL_COLOUR = 'disabled:cursor-default disabled:opacity-100 disabled:hover:bg-primary';

/**
 * The selected option takes the primary treatment, the other the outline treatment. While
 * saving, every button keeps the muted disabled look.
 */
function optionClass(selected: boolean, saving: boolean): string {
  if (!selected) return BUTTON_SECONDARY;
  return saving ? BUTTON_PRIMARY : `${BUTTON_PRIMARY} ${SELECTED_FULL_COLOUR}`;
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
        disabled={saving || on}
        onClick={() => onChange(true)}
        className={optionClass(on, saving)}
      >
        {onLabel}
      </button>
      <button
        type="button"
        aria-pressed={!on}
        disabled={saving || !on}
        onClick={() => onChange(false)}
        className={optionClass(!on, saving)}
      >
        {offLabel}
      </button>
    </>
  );
}
