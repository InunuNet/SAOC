import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

import {
  claimScannerElement,
  decideLateScanAction,
  isScannerOwner,
  releaseScanner,
  resetScannerOwner,
  type ScannerLike,
} from './door-scanner-lifecycle';

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: string) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (reason: string) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeScanner extends ScannerLike {
  scanning: boolean;
  stopCalls: number;
  clearCalls: number;
  stopGate: Deferred;
}

function fakeScanner(scanning: boolean): FakeScanner {
  const stopGate = deferred();
  return {
    scanning,
    get isScanning() {
      return this.scanning;
    },
    stopCalls: 0,
    clearCalls: 0,
    stopGate,
    stop() {
      this.stopCalls += 1;
      return stopGate.promise;
    },
    clear() {
      this.clearCalls += 1;
    },
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => resetScannerOwner());

test('A scanning, unmount, B mounts, A.stop resolves: B element is not cleared', async () => {
  const a = fakeScanner(true);
  const b = fakeScanner(false);
  claimScannerElement(a);
  releaseScanner(a); // unmount cleanup
  claimScannerElement(b); // new mount starts before A.stop() resolves
  a.stopGate.resolve();
  await flush();
  assert.equal(a.stopCalls, 1);
  assert.equal(a.clearCalls, 0);
  assert.equal(isScannerOwner(b), true);
});

test('A scanning, unmount, no B: stream stopped once and element cleared once', async () => {
  const a = fakeScanner(true);
  claimScannerElement(a);
  releaseScanner(a);
  a.stopGate.resolve();
  await flush();
  assert.equal(a.stopCalls, 1);
  assert.equal(a.clearCalls, 1);
});

test('release of a scanner that is not scanning never calls stop()', () => {
  const a = fakeScanner(false);
  claimScannerElement(a);
  releaseScanner(a);
  assert.equal(a.stopCalls, 0);
  assert.equal(a.clearCalls, 1);
});

test('a rejected stop() is swallowed and does not clear', async () => {
  const a = fakeScanner(true);
  claimScannerElement(a);
  releaseScanner(a);
  a.stopGate.reject('boom');
  await flush();
  assert.equal(a.clearCalls, 0);
});

test('a throwing clear() or stop() never escapes release', () => {
  const a: ScannerLike = {
    isScanning: false,
    stop: () => Promise.resolve(),
    clear: () => {
      throw 'element gone';
    },
  };
  claimScannerElement(a);
  assert.doesNotThrow(() => releaseScanner(a));
});

test('A pending, cleanup, B running, A rejects: B stays the owner and A is ignored', async () => {
  const a = fakeScanner(false);
  const b = fakeScanner(false);
  claimScannerElement(a);
  releaseScanner(a);
  claimScannerElement(b);
  assert.equal(decideLateScanAction('failed', isScannerOwner(a)), 'ignore');
  assert.equal(decideLateScanAction('failed', isScannerOwner(b)), 'apply');
});

test('A pending, cleanup, A resolves: A is released and stopped once', async () => {
  const a = fakeScanner(false);
  claimScannerElement(a);
  releaseScanner(a); // cleanup while A is still opening: nothing to stop yet
  assert.equal(a.stopCalls, 0);
  a.scanning = true; // camera finishes opening afterwards
  assert.equal(decideLateScanAction('started', isScannerOwner(a)), 'release');
  releaseScanner(a);
  a.stopGate.resolve();
  await flush();
  assert.equal(a.stopCalls, 1);
});
