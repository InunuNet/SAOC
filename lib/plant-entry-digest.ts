import { createHash } from 'node:crypto';

import type { PlantEntryDraft } from './plant-entry.ts';

/**
 * SHA-256 digest of the canonical content of a validated plant entry, stored on the submission
 * token record (never the content itself). Server only: node:crypto must not reach the browser.
 *
 * Canonical means what buildPlantEntry would store: the grower fields and every plant line in a
 * fixed order, text trimmed, the two judging flags coerced to booleans exactly as buildPlantEntry
 * does. Key order and surrounding whitespace in the request therefore cannot change the digest,
 * and any change to a grower field or a plant line does. The honeypot, the token and the
 * acceptance flags (all required to be true) are not content.
 */
export function plantEntryDigest(input: PlantEntryDraft): string {
  const canonical = [
    input.name.trim(),
    input.surname.trim(),
    input.societyName,
    input.contactCell.trim(),
    input.email.trim(),
    input.plants.map((plant) => [
      plant.plantName.trim(),
      plant.classNumber.trim(),
      plant.nationalShowJudging === true,
      plant.saocJudging === true,
    ]),
  ];
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
