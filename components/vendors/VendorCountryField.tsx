'use client';

import { useEffect, useId, useState } from 'react';

import {
  COUNTRIES,
  COUNTRIES_DISPLAY_ORDER,
  enterChoice,
  filterCountries,
  initialActiveIndex,
  normaliseCountrySearch,
} from '@/lib/countries';
import { vendorFieldInputClass, vendorFieldLabelClass } from './VendorFormField';

// Searchable country dropdown (ARIA 1.2 editable combobox with a list popup). Type to filter,
// Arrow keys move, Enter picks, Escape closes. The stored value is always an exact name from
// lib/countries.ts or '' -- the server accepts nothing else. Field chrome reuses
// VendorFormField's classes; no new visual design. id contract matches VendorFormField:
// id="vendor-register-<fieldKey>".
interface VendorCountryFieldProps {
  fieldKey: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  placeholder?: string;
}

const optionClass = 'min-h-[44px] cursor-pointer px-3.5 py-2.5 font-sans text-[15px] text-ink';
const optionActiveClass = 'bg-ink/10';
const listboxClass =
  'absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-[8px] border border-muted bg-ivory py-1';

export function VendorCountryField({
  fieldKey,
  label,
  value,
  onChange,
  disabled,
  placeholder,
}: VendorCountryFieldProps) {
  const baseId = `vendor-register-${fieldKey}`;
  const listId = `${useId()}-listbox`;
  const [query, setQuery] = useState(value);
  const [open, setOpen] = useState(false);
  // -1 = no highlighted option. Opening highlights the chosen value (if any); typing or
  // ArrowDown highlights the first match.
  const [activeIndex, setActiveIndex] = useState(-1);

  // A query equal to the chosen value is "not filtering": open the full list again.
  const shown = open && query !== value ? filterCountries(query) : [...COUNTRIES_DISPLAY_ORDER];
  const activeId = open && shown[activeIndex] ? `${baseId}-option-${activeIndex}` : undefined;

  function openList() {
    if (open) return;
    setActiveIndex(initialActiveIndex(value));
    setOpen(true);
  }

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document.getElementById(`${baseId}-option-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex, baseId]);

  function select(name: string) {
    setQuery(name);
    onChange(name);
    setOpen(false);
  }

  function closeAndReconcile() {
    setOpen(false);
    const exact = COUNTRIES.find((c) => normaliseCountrySearch(c) === normaliseCountrySearch(query));
    if (exact) {
      setQuery(exact);
      onChange(exact);
    } else {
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
    }
  }

  function handleInput(next: string) {
    setQuery(next);
    setActiveIndex(0);
    setOpen(true);
    if (next.trim() === '') onChange('');
  }

  return (
    <div className="relative space-y-1.5">
      <label htmlFor={baseId} className={vendorFieldLabelClass}>
        {label}
      </label>
      <input
        id={baseId}
        name={fieldKey}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={query}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => handleInput(e.target.value)}
        onFocus={openList}
        onClick={openList}
        onBlur={closeAndReconcile}
        onKeyDown={handleKeyDown}
        className={`${vendorFieldInputClass} w-full`}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={label}
        hidden={!open}
        className={listboxClass}
      >
        {open
          ? shown.map((name, index) => (
              <li
                key={name}
                id={`${baseId}-option-${index}`}
                role="option"
                aria-selected={name === value}
                className={`${optionClass} ${index === activeIndex ? optionActiveClass : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => select(name)}
                onMouseMove={() => setActiveIndex(index)}
              >
                {name}
              </li>
            ))
          : null}
      </ul>
      <p className="sr-only" role="status" aria-live="polite">
        {open ? `${shown.length} ${shown.length === 1 ? 'country' : 'countries'} available` : ''}
      </p>
    </div>
  );
}
