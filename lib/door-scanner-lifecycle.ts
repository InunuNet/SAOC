// Decides what a late start() result may do. Scanners are created per mount or retry and share one
// DOM element, so a result from an instance that is no longer current (unmounted, or replaced by
// a newer scan) must never touch shared state such as the camera status.
export type ScanStartOutcome = 'started' | 'failed';

// apply: update component state. release: stale but running, so stop its camera. ignore: stale
// failure, swallow it.
export type LateScanAction = 'apply' | 'release' | 'ignore';

export function decideLateScanAction(outcome: ScanStartOutcome, isCurrent: boolean): LateScanAction {
  if (isCurrent) return 'apply';
  return outcome === 'started' ? 'release' : 'ignore';
}

// A stale scanner may only wipe the shared element when no newer scanner owns it; clearing while
// a newer one is running would blank its live viewfinder.
export function mayClearSharedElement(currentScannerExists: boolean): boolean {
  return !currentScannerExists;
}
