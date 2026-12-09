/**
 * door-scanner-switch-state.mts: the Door scanner On/Off buttons follow the current setting.
 * Exit 0 when every case passes, 1 otherwise.
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { DoorScannerSwitch } from '../../components/admin/DoorScannerSwitch';

const SELECTED_CLASS = 'bg-primary';
const OUTLINE_CLASS = 'border-accent';

interface ButtonInfo {
  label: string;
  pressed: string;
  cls: string;
  disabled: boolean;
  ariaDisabled: boolean;
}

function buttons(on: boolean, saving = false): ButtonInfo[] {
  const html = renderToStaticMarkup(
    React.createElement(DoorScannerSwitch, {
      on,
      saving,
      onLabel: 'On',
      offLabel: 'Off',
      onChange: () => undefined,
    }),
  );
  return [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => ({
    label: m[2],
    pressed: /aria-pressed="(true|false)"/.exec(m[1])?.[1] ?? 'missing',
    cls: /class="([^"]*)"/.exec(m[1])?.[1] ?? '',
    disabled: /(^|\s)disabled(=|\s|$)/.test(m[1]),
    ariaDisabled: /aria-disabled="true"/.test(m[1]),
  }));
}

let failures = 0;
function expect(name: string, ok: boolean): void {
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}\n`);
}

for (const on of [true, false]) {
  const [onBtn, offBtn] = buttons(on);
  const [sel, other] = on ? [onBtn, offBtn] : [offBtn, onBtn];
  expect(`on=${on}: ${sel.label} pressed`, sel.pressed === 'true');
  expect(`on=${on}: ${other.label} not pressed`, other.pressed === 'false');
  expect(`on=${on}: ${sel.label} selected style`, sel.cls.includes(SELECTED_CLASS));
  expect(`on=${on}: ${other.label} outline style`, other.cls.includes(OUTLINE_CLASS));
  expect(`on=${on}: ${other.label} not selected style`, !other.cls.includes(SELECTED_CLASS));
}

for (const on of [true, false]) {
  const [onBtn, offBtn] = buttons(on);
  const [sel, other] = on ? [onBtn, offBtn] : [offBtn, onBtn];
  expect(`on=${on}: ${sel.label} (current state) aria-disabled, not disabled`,
    sel.ariaDisabled && !sel.disabled);
  expect(`on=${on}: ${other.label} enabled`, !other.disabled && !other.ariaDisabled);
  expect(
    `on=${on}: ${sel.label} keeps the not-allowed cursor, full opacity and primary hover`,
    sel.cls.includes('aria-disabled:cursor-not-allowed') && sel.cls.includes('aria-disabled:hover:bg-primary'),
  );
  const saving = buttons(on, true);
  const savingSel = on ? saving[0] : saving[1];
  expect(`on=${on}: ${savingSel.label} keeps the muted look while saving`,
    savingSel.ariaDisabled && !savingSel.cls.includes('aria-disabled:hover:bg-primary')
      && savingSel.cls.includes('aria-disabled:opacity-50'));
  expect(`on=${on}: both aria-disabled, none really disabled while saving`,
    saving.every((b) => b.ariaDisabled && !b.disabled));
}

process.exit(failures === 0 ? 0 : 1);
