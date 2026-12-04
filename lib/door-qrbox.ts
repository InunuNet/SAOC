// html5-qrcode throws "minimum size of 'config.qrbox' dimension value is 50px" when the qrbox
// function returns a side under 50 (a zero or tiny viewfinder: hidden, unlaid-out or detached
// container). A box wider than the viewfinder is only truncated by the library, so the floor is
// the sole hard requirement.
export const QR_BOX_MIN_SIDE = 50;
export const QR_BOX_RATIO = 0.7;

export function computeQrBoxSide(viewfinderWidth: number, viewfinderHeight: number): number {
  const smaller = Math.min(viewfinderWidth, viewfinderHeight);
  const side = Number.isFinite(smaller) ? Math.floor(smaller * QR_BOX_RATIO) : 0;
  return Math.max(QR_BOX_MIN_SIDE, side);
}

export function qrBoxForViewfinder(
  viewfinderWidth: number,
  viewfinderHeight: number
): { width: number; height: number } {
  const side = computeQrBoxSide(viewfinderWidth, viewfinderHeight);
  return { width: side, height: side };
}
