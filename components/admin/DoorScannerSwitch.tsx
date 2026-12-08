import { BUTTON_PRIMARY, BUTTON_SECONDARY } from '@/components/admin/tokens';

interface DoorScannerSwitchProps {
  on: boolean;
  saving: boolean;
  onLabel: string;
  offLabel: string;
  onChange: (next: boolean) => void;
}

/**
 * The selected button is aria-disabled, not disabled (it is the current state): a disabled
 * button drops keyboard focus to the page top. It keeps its full colour.
 */
const SELECTED_FULL_COLOUR = 'aria-disabled:cursor-default aria-disabled:hover:bg-primary';

/**
 * The selected option takes the primary treatment, the other the outline treatment. While
 * saving, every button keeps the muted disabled look.
 */
function optionClass(selected: boolean, saving: boolean): string {
  if (!selected) return BUTTON_SECONDARY;
  return saving ? BUTTON_PRIMARY : `${BUTTON_PRIMARY} ${SELECTED_FULL_COLOUR}`;
}

/** While saving every button is really disabled; the selected one is otherwise aria-disabled. */
function selectedProps(selected: boolean, saving: boolean) {
  if (saving) return { disabled: true };
  return selected ? { 'aria-disabled': true as const } : {};
}

/** On/Off buttons whose colour and aria-pressed follow the current door scanner setting. */
export function DoorScannerSwitch({
  on,
  saving,
  onLabel,
  offLabel,
  onChange,
}: DoorScannerSwitchProps) {
  // Choosing the option that is already selected does nothing.
  function pick(next: boolean): void {
    if (next !== on) onChange(next);
  }

  return (
    <>
      <button
        type="button"
        aria-pressed={on}
        {...selectedProps(on, saving)}
        onClick={() => pick(true)}
        className={optionClass(on, saving)}
      >
        {onLabel}
      </button>
      <button
        type="button"
        aria-pressed={!on}
        {...selectedProps(!on, saving)}
        onClick={() => pick(false)}
        className={optionClass(!on, saving)}
      >
        {offLabel}
      </button>
    </>
  );
}
