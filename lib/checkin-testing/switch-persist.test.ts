import assert from 'node:assert/strict';
import test from 'node:test';

import { deployEnvForHeaders } from './request';
import { clearCheckinTestingCache, getCheckinTestingState } from './resolve';
import { isStoredEnv } from './env';
import { isCheckinTestingOn, planCheckinTestingChange } from './switch';

const NOW = new Date('2026-12-05T13:18:03.254Z');
const HEADERS = new Headers({ host: 'saoc.co.za', 'x-forwarded-host': 'saoc.co.za' });

test('a switch written through the route env reads ON through the page env, on a stale instance', async () => {
  const writeEnv = deployEnvForHeaders(HEADERS);
  const pageEnv = deployEnvForHeaders(HEADERS);
  assert.equal(writeEnv, pageEnv);
  assert.ok(isStoredEnv(writeEnv));
  clearCheckinTestingCache(writeEnv);

  // This instance read the switch while it was off, and cached that answer.
  const store: { doc?: Record<string, unknown> } = {};
  const read = async () => store.doc;
  assert.equal(await getCheckinTestingState(writeEnv, NOW, read), null);

  // Another instance handles the POST: the plan is stored as the route writes it.
  const plan = planCheckinTestingChange({
    on: true,
    durationHours: 24,
    now: NOW,
    env: writeEnv,
    actor: { uid: 'owner', email: null },
  });
  assert.ok(plan.ok);
  store.doc = { ...plan.state };

  const later = new Date(NOW.getTime() + 5_000);
  assert.equal(isCheckinTestingOn(await getCheckinTestingState(writeEnv, later, read), later), false);
  const fresh = await getCheckinTestingState(writeEnv, later, read, { fresh: true });
  assert.equal(isCheckinTestingOn(fresh, later), true);
});
