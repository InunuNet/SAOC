// Lee-Ann's plant entry form copy, character for character from her document (revision of
// 1 Dec 2026, golden .agent/memory/project/specs/plant-entry-form/goldens/leeann-form-source.md).
// Typos, capitals and punctuation are hers. Her bracketed instructions to the developer and her
// "For Developer" paragraphs are deliberately absent. Generated from the golden; edit nothing here
// without her document changing first.
import { PLANT_ENTRY_SOCIETIES } from './plant-entry.ts';

export interface PlantEntryTerm {
  number: number;
  text: string;
  /** The tick box she marked on this term, as its key in the draft's `accepted`. */
  accepts?: 'diseaseRemoval' | 'lateEntries' | 'collection';
  /** Paragraphs under the term heading (term 10 only). */
  paragraphs?: readonly string[];
  /** Bullets under the paragraphs (term 10 only). */
  bullets?: readonly string[];
  /** Paragraphs after the bullets (term 10 only). */
  closing?: readonly string[];
}

export const PLANT_ENTRY_EMAIL_HEADING = 'SAOC NATIONAL SHOW PLANT SUBMISSION FORM';
export const PLANT_ENTRY_TERMS_HEADING = "Terms and conditions of entry and other information required by the Plant Grower.";
export const PLANT_ENTRY_TERMS: readonly PlantEntryTerm[] = [
  { number: 1, text: "This form will be emailed to you. Please print it out for your own reference.", },
  { number: 2, text: "All growers wanting to submit plants for judging must be SAOC members.", },
  { number: 3, text: "Plants entered must be labelled with the plant’s correct name, and entry number as generated on this entry form. Please use a discreet sticker as the official Plant label will be provided to you on submission.", },
  { number: 4, text: "The show manager reserves the right to remove any plant suspected of being diseased or infested by pests.", accepts: 'diseaseRemoval', },
  { number: 5, text: "No plants received after the stated times on the show schedule will be entered for judging.", accepts: 'lateEntries', },
  { number: 6, text: "Please indicate on this form if permission is granted for the entry of a plant or cut inflorescence is to be considered for SAOC Award Judging if it is deemed worthy.", },
  { number: 7, text: "If Award Judging is not desired, please indicate this on the entry form.", },
  { number: 8, text: "No plant will be removed from the venue until the end of the show and will be done in an orderly format by alphabetical order of Growers or Society. Please note that you will be given a time for collection when you deliver your entries.", accepts: 'collection', },
  { number: 9, text: "No grower, society member or member of the public may be present during plant judging. Please understand that this is done to protect all parties.", },
  {
    number: 10,
    text: "Plants and Flowers Displayed at the Exhibitor's Risk:",
    paragraphs: ["All plants, flowers, containers, accessories and other property submitted for display at the SAOC National Show remain entirely at the risk and responsibility of the exhibitor.", "The South African Orchid Council (SAOC), the organising committee, the host societies, the venue owners, their employees, volunteers and appointed representatives will not be responsible or liable for any loss, theft, damage, breakage, deterioration or destruction of any plant or other property belonging to an exhibitor while it is being transported to or from the venue, received, handled, stored, displayed or held at the show venue.", "This includes, but is not limited to, loss or damage arising from:"],
    bullets: ["Theft, disappearance or unauthorised removal.", "Accidental damage, breakage or mishandling.", "Damage caused by other exhibitors, members of the public or third parties.", "Fire, water, adverse weather conditions, power failures or other unforeseen events.", "Changes in temperature, humidity, lighting or other environmental conditions.", "Pests, disease or deterioration of plants and flowers during the show period."],
    closing: ["Although the organisers will take reasonable steps to provide an orderly and secure exhibition environment, no guarantee is given that plants or other property will be protected against loss, theft, damage or deterioration.", "Exhibitors are strongly advised to ensure that their plants and other property are adequately insured for the duration of the event, including transportation to and from the venue. The organisers do not provide insurance cover on behalf of exhibitors.", "By submitting plants for exhibition, the exhibitor acknowledges and accepts these conditions, subject always to any liability that cannot lawfully be excluded under applicable South African law."],
  },
];
export const PLANT_ENTRY_DECLARATION = "I declare that the information provided on this form is correct and that I am the owner or authorised representative of the plants submitted. I accept the conditions of entry and agree to abide by the SAOC National Show rules and judging regulations.";

export const PLANT_ENTRY_LABELS = {
  growerGroup: 'DETAILS OF GROWER',
  name: 'Name',
  surname: 'Surname',
  societyName: 'Society Name',
  contactCell: 'Contact Cell Number',
  email: 'Email Address',
  growerCode: 'Grower Identifier number',
  plantGroup: 'PLANT ENTRY DETAILS',
  plantName: 'Plant Name',
  classNumber: 'Class Number',
  nationalShowJudging: 'National Show Judging',
  saocJudging: 'SAOC Judging',
  plantId: 'Plant Identifier number',
} as const;

export const PLANT_ENTRY_SOCIETY_NAMES: readonly string[] = PLANT_ENTRY_SOCIETIES.map(
  (society) => society.name,
);
