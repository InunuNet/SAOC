// Pack-up day choice (Lee-Ann, 11 Dec 2026): pack-up is any time from 4:30 pm on Sunday 26
// September 2027 to 12 pm on Monday 27 September 2027. The chosen option's label text is stored in
// the existing `loadOutSlot` string, so older free-text values keep displaying as stored.
export const VENDOR_PACK_UP_NOTE =
  'Pack-up is any time from 4:30 pm on Sunday to 12 pm on Monday.';

export const VENDOR_PACK_UP_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  {
    value: 'Sunday 26 September, from 4:30 pm',
    label: 'Sunday 26 September, from 4:30 pm',
  },
  {
    value: 'Monday 27 September, by 12 pm',
    label: 'Monday 27 September, by 12 pm',
  },
];
