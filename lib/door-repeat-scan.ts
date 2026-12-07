/** A code just admitted is ignored for this long, so a ticket held under the camera does not
 *  flip from the tick to "Already used". */
export const REPEAT_SCAN_IGNORE_MS = 10_000;

export interface AdmittedScan {
  code: string;
  at: number;
}

/** True when `code` is the code admitted less than `REPEAT_SCAN_IGNORE_MS` before `now`. */
export function isRepeatOfAdmitted(
  last: AdmittedScan | null,
  code: string,
  now: number
): boolean {
  if (!last || last.code !== code) return false;
  return now - last.at < REPEAT_SCAN_IGNORE_MS;
}
