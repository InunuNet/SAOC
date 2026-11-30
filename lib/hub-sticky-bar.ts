// When the tickets hub's sticky order bar may show (NOS Design TH-R1, QA round 4). It is decided
// from geometry alone, so a jump in either direction lands on the right state: the sticky bar
// shows while the in-flow order bar is not yet FULLY in view, and only while that bar is still
// below the viewport. Once the in-flow bar is fully in view, or has been passed, it stays hidden.

/** The sticky bar shows with a total above 0 until the in-flow bar's bottom edge is on screen. */
export function stickyBarShown(
  active: boolean,
  inFlowBottom: number,
  viewportHeight: number
): boolean {
  return active && inFlowBottom > viewportHeight;
}
