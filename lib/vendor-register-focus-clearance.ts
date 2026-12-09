// A focused control must not end up under the sticky total bar. Chromium does not scroll a
// field that is already partly in view, so the form nudges it when its bottom edge reaches the
// bar's top edge (or the field is cut off by the viewport).
export interface ClearanceRect {
  top: number;
  bottom: number;
}

/** True when the control's bottom edge sits at or below the bar's top edge. */
export function needsScrollClearOfBar(control: ClearanceRect, barTop: number): boolean {
  return control.bottom > barTop;
}
