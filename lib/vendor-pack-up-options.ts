// Pack-up day choice (Lee-Ann, via Brad, 11 Dec 2026): pack-up is on Sunday 26 September 2027
// from when the show closes at 4:30 pm until 7 pm, or on Monday 27 September 2027 from 8 am to
// 12 pm. The chosen option's label text is stored in the existing `loadOutSlot` string, so older
// free-text values keep displaying as stored.
export const VENDOR_PACK_UP_NOTE =
  'Pack-up is on Sunday from when the show closes at 4:30 pm until 7 pm, or on Monday from 8 am to 12 pm.';

export const VENDOR_PACK_UP_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  {
    value: 'Sunday 26 September, 4:30 pm to 7 pm',
    label: 'Sunday 26 September, 4:30 pm to 7 pm',
  },
  {
    value: 'Monday 27 September, 8 am to 12 pm',
    label: 'Monday 27 September, 8 am to 12 pm',
  },
];
