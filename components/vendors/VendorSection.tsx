import type { ReactNode } from 'react';

// One headed section of the registration form. Lee-Ann's note for the section renders as the
// first element after the heading, one paragraph per paragraph of her text, with nothing between
// (round 1 F4: copy-blocks.golden.json). A section without a note puts its fields right after the
// heading.
export const vendorSectionHeadingClass = 'font-serif font-normal text-[20px] text-ink';
export const vendorSectionNoteClass = 'font-sans text-[13px] leading-relaxed text-ink/70';

interface VendorSectionProps {
  heading: string;
  /** Optional id for the heading, so a scroll box can name itself by it. */
  headingId?: string;
  /** Her note, one entry per paragraph. */
  notes?: readonly string[];
  children?: ReactNode;
}

export function VendorSection({ heading, headingId, notes = [], children }: VendorSectionProps) {
  return (
    <div className="space-y-5">
      <h3 id={headingId} className={vendorSectionHeadingClass}>
        {heading}
      </h3>
      {notes.map((note) => (
        <p key={note} className={vendorSectionNoteClass}>
          {note}
        </p>
      ))}
      {children}
    </div>
  );
}
