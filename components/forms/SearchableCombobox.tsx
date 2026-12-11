'use client';

import { useEffect, useId, useState } from 'react';

import { enterChoice, initialActiveIndex, normaliseCountrySearch } from '@/lib/countries';

// Searchable dropdown (ARIA 1.2 editable combobox with a list popup). Type to filter, Arrow keys
// move, Enter picks, Escape closes. The value is always an exact entry of `options` or ''.
// Shared by the vendor country field and the phone country-code picker; the caller supplies the
// field chrome classes, so this component adds no visual design of its own.
interface SearchableComboboxProps {
  id: string;
  name: string;
  /** Visible label text; omit to label the input with `ariaLabel` alone. */
  label?: string;
  ariaLabel?: string;
  labelClass?: string;
  inputClass: string;
  options: readonly string[];
  filter: (query: string) => string[];
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  placeholder?: string;
  /** Singular and plural noun for the screen-reader count, e.g. 'country', 'countries'. */
  nouns: readonly [string, string];
  // Compact text shown while the list is closed (e.g. "+27"); the list keeps the full labels.
  closedDisplay?: (value: string) => string;
  wrapperClass?: string;
  listClass?: string;
  /** Marks the input invalid and points it at the error message that explains why. */
  invalid?: boolean;
  describedBy?: string;
  /** Maps typed shorthand (e.g. "RSA") to an option; the match is committed like an exact one. */
  resolveAlias?: (query: string) => string | undefined;
  /**
   * When set, typed text with no match is kept on screen (never silently cleared) and reported
   * here, with null once it matches or is emptied.
   */
  onUnmatched?: (text: string | null) => void;
}

const optionClass = 'min-h-[44px] cursor-pointer px-3.5 py-2.5 font-sans text-[15px] text-ink';
const optionActiveClass = 'bg-ink/10';
const LIST_RESET_STYLE: React.CSSProperties = {
  listStyle: 'none',
  marginBlock: 0,
  marginBlockStart: '0.25rem',
  paddingInline: 0,
};
// ".doc-prose li + li" adds a gap between items; the options sit flush.
const OPTION_RESET_STYLE: React.CSSProperties = { marginBlock: 0 };
const defaultListClass =
  'absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-[8px] border border-muted bg-ivory py-1';

export function SearchableCombobox({
  id: baseId,
  name,
  label,
  ariaLabel,
  labelClass,
  inputClass,
  options,
  filter,
  value,
  onChange,
  disabled,
  placeholder,
  nouns,
  closedDisplay,
  wrapperClass = 'relative space-y-1.5',
  listClass = defaultListClass,
  invalid = false,
  describedBy,
  resolveAlias,
  onUnmatched,
}: SearchableComboboxProps) {
  const listId = `${useId()}-listbox`;
  const [query, setQuery] = useState(value);
  const [open, setOpen] = useState(false);
  // -1 = no highlighted option. Opening highlights the chosen value (if any); typing or
  // ArrowDown highlights the first match.
  const [activeIndex, setActiveIndex] = useState(-1);

  // The parent can change the value (a pasted international number); show it. Adjusting state
  // during render, not in an effect, avoids a stale frame.
  const [seenValue, setSeenValue] = useState(value);
  // Typed text that matched nothing stays on screen even when the parent clears the saved value.
  const [keptText, setKeptText] = useState<string | null>(null);
  if (value !== seenValue) {
    setSeenValue(value);
    if (keptText === null || value !== '') setQuery(value);
  }

  // A query equal to the chosen value is "not filtering": open the full list again.
  const shown = open && query !== value ? filter(query) : [...options];
  const activeId = open && shown[activeIndex] ? `${baseId}-option-${activeIndex}` : undefined;

  function openList() {
    if (open) return;
    setActiveIndex(initialActiveIndex(value, options));
    setOpen(true);
  }

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document.getElementById(`${baseId}-option-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex, baseId]);

  function select(choice: string) {
    setKeptText(null);
    setQuery(choice);
    onChange(choice);
    setOpen(false);
  }

  function closeAndReconcile() {
    setOpen(false);
    const exact =
      options.find((o) => normaliseCountrySearch(o) === normaliseCountrySearch(query)) ??
      resolveAlias?.(query);
    if (exact) {
      setQuery(exact);
      onChange(exact);
      onUnmatched?.(null);
    } else if (onUnmatched && query.trim() !== '') {
      setKeptText(query);
      onUnmatched(query);
    } else {
      // An empty box is a valid answer: it ends any earlier "no match" state.
      setKeptText(null);
      onUnmatched?.(null);
      setQuery(value);
    }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        openList();
        if (!value) setActiveIndex(0);
      } else {
        setActiveIndex((i) => Math.min(i + 1, shown.length - 1));
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (open) setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (event.key === 'Enter' && open) {
      const choice = enterChoice(shown, activeIndex);
      if (choice) {
        event.preventDefault();
        select(choice);
      } else {
        // No highlighted option: close and let the form submit normally.
        closeAndReconcile();
      }
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
      setQuery(value);
      setKeptText(null);
      onUnmatched?.(null);
    }
  }

  function handleInput(next: string) {
    setKeptText(null);
    setQuery(next);
    setActiveIndex(0);
    setOpen(true);
    if (next.trim() === '') onChange('');
    onUnmatched?.(null);
  }

  return (
    <div className={wrapperClass}>
      {label ? (
        <label htmlFor={baseId} className={labelClass}>
          {label}
        </label>
      ) : null}
      <input
        id={baseId}
        name={name}
        type="text"
        role="combobox"
        aria-label={label ? undefined : ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        aria-activedescendant={activeId}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={closedDisplay && value && (!open || query === value) ? closedDisplay(value) : query}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => handleInput(e.target.value)}
        onFocus={(e) => {
          openList();
          if (closedDisplay) e.currentTarget.select();
        }}
        onClick={(e) => {
          openList();
          if (closedDisplay && query === value) e.currentTarget.select();
        }}
        onBlur={closeAndReconcile}
        onKeyDown={handleKeyDown}
        className={inputClass}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={label ?? ariaLabel}
        hidden={!open}
        // A scrollable box with no focusable child is a Tab stop in Chrome; the list closes on
        // blur, so focus would drop to the page body. Options are reached with the arrow keys.
        tabIndex={-1}
        // A press anywhere on the list (an option, its padding, its scrollbar) must not move
        // focus off the input: that blur would close the list before the press registers.
        onMouseDown={(e) => e.preventDefault()}
        className={listClass}
        // Inline so a page's prose rules (".doc-prose ul": bullets, indent, margins) cannot reach
        // the popup, whatever stylesheet layer they live in.
        style={LIST_RESET_STYLE}
      >
        {open
          ? shown.map((option, index) => (
              <li
                key={option}
                id={`${baseId}-option-${index}`}
                role="option"
                aria-selected={option === value}
                style={OPTION_RESET_STYLE}
                className={`${optionClass} ${index === activeIndex ? optionActiveClass : ''}`}
                onClick={() => select(option)}
                onMouseMove={() => setActiveIndex(index)}
              >
                {option}
              </li>
            ))
          : null}
      </ul>
      <p className="sr-only" role="status" aria-live="polite">
        {open ? `${shown.length} ${shown.length === 1 ? nouns[0] : nouns[1]} available` : ''}
      </p>
    </div>
  );
}
