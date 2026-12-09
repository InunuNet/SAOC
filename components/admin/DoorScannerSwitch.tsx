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
 * button drops keyboard focus to the page top. It keeps its full colour (opacity 1) and the not-allowed cursor it had.
 */
const SAVING_MUTED = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';
const SELECTED_FULL_COLOUR = 'aria-disabled:cursor-not-allowed aria-disabled:hover:bg-primary';

/**
 * The selected option takes the primary treatment, the other the outline treatment. While
 * saving, every button keeps the muted disabled look.
 */
function optionClass(selected: boolean, saving: boolean): string {
  const base = selected ? BUTTON_PRIMARY : BUTTON_SECONDARY;
  if (saving) return `${base} ${SAVING_MUTED}`;
  return selected ? `${base} ${SELECTED_FULL_COLOUR}` : base;
}

/** While saving every button is aria-disabled; otherwise only the selected one is. */
function stateProps(selected: boolean, saving: boolean) {
  const ariaDisabled = saving || selected;
  return {
    'aria-busy': saving,
    ...(ariaDisabled ? { 'aria-disabled': true as const } : {}),
  };
}

/** On/Off buttons whose colour and aria-pressed follow the current door scanner setting. */
export function DoorScannerSwitch({
  on,
  saving,
  onLabel,
  offLabel,
  onChange,
}: DoorScannerSwitchProps) {
  // Choosing the selected option, or any option while saving, does nothing.
  function pick(next: boolean): void {
    if (!saving && next !== on) onChange(next);
  }

  return (
    <>
      <button
        type="button"
        aria-pressed={on}
        {...stateProps(on, saving)}
        onClick={() => pick(true)}
        className={optionClass(on, saving)}
      >
        {onLabel}
      </button>
      <button
        type="button"
        aria-pressed={!on}
        {...stateProps(!on, saving)}
        onClick={() => pick(false)}
        className={optionClass(!on, saving)}
      >
        {offLabel}
      </button>
    </>
  );
}
