import assert from 'node:assert/strict';
import test from 'node:test';

import { throwUnlessProduction } from '@/lib/dev-error-preview';

function run(nodeEnv: string | undefined): Error {
  const env = process.env as Record<string, string | undefined>;
  const saved = env.NODE_ENV;
  if (nodeEnv === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = nodeEnv;
  try {
    throwUnlessProduction('t');
  } catch (caught) {
    return caught as Error; // a catch binding is unknown; every throw here is an Error
  } finally {
    if (saved === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = saved;
  }
  throw new Error('did not throw');
}

test('the preview throws its marker only when NODE_ENV is exactly development', () => {
  assert.match(run('development').message, /SECRET-PREVIEW-MARKER/);
});

test('every other NODE_ENV, including unset, answers notFound', () => {
  for (const mode of ['production', 'test', '', undefined]) {
    assert.doesNotMatch(run(mode).message, /SECRET-PREVIEW-MARKER/, String(mode));
  }
});
