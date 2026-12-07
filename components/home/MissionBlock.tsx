import { MentionText } from '@/components/mentions/MentionText';
import { SiteLink } from '@/components/ui/SiteLink';

export interface MissionBlockProps {
  missionText?: string | null;
}

export function MissionBlock({ missionText }: MissionBlockProps) {
  const hasCms = typeof missionText === 'string' && missionText.trim().length > 0;

  return (
    <section className="py-24 bg-parchment">
      <div className="saoc-container">
        {/* Two-column editorial split: heading left, body right */}
        <div className="grid md:grid-cols-[5fr_7fr] gap-x-16 gap-y-10">
          {/* Left: eyebrow + headline */}
          <div>
            <div className="mb-5">
              <span className="eyebrow">Our purpose</span>
            </div>
            <h2 className="font-serif font-normal min-[942px]:font-light text-[clamp(28px,3.4vw,46px)] leading-[1.08] tracking-[-0.015em] text-primary">
              Where South African growers bring their finest blooms to the bench.
            </h2>
          </div>

          {/* Right: body text */}
          <div className="flex max-w-[64ch] flex-col gap-6 self-end">
            {hasCms ? (
              <p className="font-sans text-[16px] leading-[1.55] text-ink">
                <MentionText own="saoc">{missionText}</MentionText>
              </p>
            ) : null}
            <p className="font-sans text-[16px] leading-[1.55] text-ink">
              Our remit is orchids <strong>in cultivation</strong> — on the show bench, in the
              greenhouse, and in the community. For indigenous species in the wild, our sibling
              organisation{' '}
              <SiteLink own="saoc"
                href="https://wildorchids.co.za"
                className="inline-link"
              >
                Wild Orchids of Southern Africa
              </SiteLink>{' '}
              leads that work.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
