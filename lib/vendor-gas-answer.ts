// The Yes/No at the top of the gas section: "Will you bring any gas, open-flame or heat-producing
// equipment?" (Brad, 11 Dec 2026). Lee-Ann's table declares what the vendor brings, so it shows
// only on Yes, and Yes needs at least one row. Shared by the form and server validators and by
// the sentences beside the field. Relative imports only (the check scripts load it directly).

export const GAS_QUESTION = 'Will you bring any gas, open-flame or heat-producing equipment?';
/** The table's group label: Lee-Ann's own column words, so it never reads like an order. */
export const GAS_TABLE_LEGEND = 'Gas equipment you will bring';

export const GAS_ANSWER_REQUIRED_ERROR = 'bringsGasEquipment is required and must be a boolean';
export const GAS_ROWS_REQUIRED_ERROR = 'gasEquipmentEntries is required when bringsGasEquipment is true';

export const GAS_ANSWER_SENTENCE =
  'Please say whether you will bring any gas, open-flame or heat-producing equipment.';
export const GAS_ROWS_SENTENCE =
  'Add at least one piece of gas or heat equipment, or choose No.';

/** True when a row has any cell filled in. */
export function isGasRowTouched(row: object): boolean {
  return Object.values(row).some((cell) => typeof cell === 'string' && cell.trim() !== '');
}

/** The sentence for a raw gas-answer message, or null when the message is about something else. */
export function gasAnswerSentenceFor(rawMessage: string): string | null {
  if (rawMessage.startsWith('bringsGasEquipment ')) return GAS_ANSWER_SENTENCE;
  if (rawMessage === GAS_ROWS_REQUIRED_ERROR) return GAS_ROWS_SENTENCE;
  return null;
}
