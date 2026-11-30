// When the tickets hub's sticky order bar may show (NOS Design TH-R1, QA round 3). It shows only
// while the in-flow order bar is still BELOW the viewport: once the in-flow bar has been reached or
// scrolled past, the sticky bar stays hidden so it never covers the footer.

/** The sticky bar's height in px; the observer's bottom margin equals it so the bars hand over. */
export const STICKY_BAR_HEIGHT = 48;

export interface InFlowBarGeometry {
  isIntersecting: boolean;
  /** The in-flow bar's top edge, in viewport px. */
  top: number;
  /** The bottom of the observed viewport (already inset by the observer's root margin). */
  rootBottom: number;
}

/** True when the in-flow bar is not in view and lies below it (not above it). */
export function inFlowBarIsBelow({ isIntersecting, top, rootBottom }: InFlowBarGeometry): boolean {
  return !isIntersecting && top >= rootBottom;
}

/** The sticky bar shows with a total above 0 while the in-flow bar is still below the viewport. */
export function stickyBarShown(active: boolean, inFlowBelow: boolean): boolean {
  return active && inFlowBelow;
}
