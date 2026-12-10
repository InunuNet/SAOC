const RAND_GROUP_PATTERN = /\B(?=(\d{3})+(?!\d))/g;

/** Whole rand with a comma thousands separator, e.g. 7620 -> "R7,620". Email copy only. */
export function formatRandForEmail(amount: number): string {
  return `R${Math.round(amount).toString().replace(RAND_GROUP_PATTERN, ',')}`;
}

/** Rand and cents with a comma thousands separator, e.g. 7620 -> "R7,620.00". */
export function formatRandWithCentsForEmail(amount: number): string {
  const [whole, cents] = amount.toFixed(2).split('.');
  return `R${whole.replace(RAND_GROUP_PATTERN, ',')}.${cents}`;
}
