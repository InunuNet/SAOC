import { PLANT_ENTRY_LABELS, PLANT_ENTRY_TERMS } from '@/lib/plant-entry-copy';

// The success view: the grower code and one plant ID per line, exactly as the server issued
// them (the browser never forms a code). Her labels name the numbers; her term 1 (the form is
// emailed, print it for your own reference) is the only sentence about the copy, the heading is
// the vendor form's "Thank you".
export interface PlantEntryIssued {
  growerCode: string;
  plants: ReadonlyArray<{ plantName: string; plantId: string }>;
}

interface PlantEntrySuccessProps {
  issued: PlantEntryIssued;
}

const SUCCESS_HEADING = 'Thank you';
const EMAILED_SENTENCE = PLANT_ENTRY_TERMS[0].text;

export function PlantEntrySuccess({ issued }: PlantEntrySuccessProps) {
  return (
    <div className="space-y-4 border border-rule bg-parchment p-8">
      <h3 className="font-serif font-normal text-[22px] text-ink">{SUCCESS_HEADING}</h3>
      <p className="font-sans text-[15px] leading-relaxed text-ink/80">{EMAILED_SENTENCE}</p>
      <dl className="space-y-3 font-sans text-[15px] text-ink">
        <div>
          <dt className="font-mono text-[11px] tracking-[0.16em] text-muted">
            {PLANT_ENTRY_LABELS.growerCode}
          </dt>
          <dd data-grower-code="">{issued.growerCode}</dd>
        </div>
        {issued.plants.filter((plant) => plant.plantId !== '').map((plant) => (
          <div key={plant.plantId}>
            <dt className="font-mono text-[11px] tracking-[0.16em] text-muted">
              {PLANT_ENTRY_LABELS.plantId}
            </dt>
            <dd data-plant-id="">
              {plant.plantId}
              <span className="sr-only">, </span>
              {plant.plantName === '' ? null : <span className="text-ink/80"> {plant.plantName}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
