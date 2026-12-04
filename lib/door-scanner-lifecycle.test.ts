import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decideLateScanAction,
  mayClearSharedElement,
  type ScanStartOutcome,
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

// Mirrors beginScan: each instance's late handlers consult the decision before touching state.
function harness() {
  const log = { status: 'starting', released: [] as string[] };
  let current: string | null = null;
  const begin = (name: string, start: Deferred) => {
    current = name;
    const settled = start.promise.then(
      () => {
        const action = decideLateScanAction('started', current === name);
        if (action === 'release') log.released.push(name);
        else log.status = 'running';
      },
      () => {
        if (decideLateScanAction('failed', current === name) === 'ignore') return;
        log.status = 'error';
      }
    );
    return settled;
  };
  return { log, begin, cleanup: () => (current = null) };
}

test('A pending, cleanup, B running, A rejects: B status stays running', async () => {
  const h = harness();
  const a = deferred();
  const b = deferred();
  const aDone = h.begin('A', a);
  h.cleanup();
  const bDone = h.begin('B', b);
  b.resolve();
  await bDone;
  assert.equal(h.log.status, 'running');
  a.reject('NotAllowedError');
  await aDone;
  assert.equal(h.log.status, 'running');
  assert.deepEqual(h.log.released, []);
});

test('A pending, cleanup, A resolves: A is released and no state is set', async () => {
  const h = harness();
  const a = deferred();
  const aDone = h.begin('A', a);
  h.cleanup();
  a.resolve();
  await aDone;
  assert.equal(h.log.status, 'starting');
  assert.deepEqual(h.log.released, ['A']);
});

test('current instance applies both outcomes', () => {
  const outcomes: ScanStartOutcome[] = ['started', 'failed'];
  for (const outcome of outcomes) assert.equal(decideLateScanAction(outcome, true), 'apply');
});

test('a stale scanner clears the shared element only when no newer scanner exists', () => {
  assert.equal(mayClearSharedElement(true), false);
  assert.equal(mayClearSharedElement(false), true);
});
