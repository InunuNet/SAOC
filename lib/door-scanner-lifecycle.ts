// Door scanner lifecycle. Every scanner (per mount or retry, across component instances) shares
// one DOM element, so a module-level owner records which scanner currently holds it. A result or
// cleanup from a scanner that is no longer the owner must not touch shared state or wipe the
// element; it only releases its own camera.
export interface ScannerLike {
  readonly isScanning: boolean;
  stop(): Promise<void>;
  clear(): void;
}

let owner: ScannerLike | null = null;

export function claimScannerElement(scanner: ScannerLike): void {
  owner = scanner;
}

export function isScannerOwner(scanner: ScannerLike): boolean {
  return owner === scanner;
}

export function resetScannerOwner(): void {
  owner = null;
}

// Stops the stream (stop() closes every video track, see html5-qrcode RenderedCameraImpl.close)
// and wipes the shared element only when no newer scanner owns it. Never calls stop() on a
// scanner that is not scanning, and swallows its own failures.
export function releaseScanner(scanner: ScannerLike): void {
  if (owner === scanner) owner = null;

  const clearIfUnowned = () => {
    if (owner === null) scanner.clear();
  };

  try {
    if (!scanner.isScanning) {
      clearIfUnowned();
      return;
    }
    scanner.stop().then(clearIfUnowned).catch(() => undefined);
  } catch {
    // stop()/clear() throw when the scanner is in the wrong state or the element is gone.
  }
}

export type ScanStartOutcome = 'started' | 'failed';

// apply: update component state. release: stale but running, stop its camera. ignore: stale
// failure, swallow it.
export type LateScanAction = 'apply' | 'release' | 'ignore';

export function decideLateScanAction(outcome: ScanStartOutcome, isCurrent: boolean): LateScanAction {
  if (isCurrent) return 'apply';
  return outcome === 'started' ? 'release' : 'ignore';
}
