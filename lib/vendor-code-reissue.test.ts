import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { isRegistrationConsumed } from './vendor-code-reissue';

test('an application with a consumed registration token is registered', () => {
  assert.equal(isRegistrationConsumed({ registrationTokenConsumedAt: new Date() }), true);
});

test('an application with a consumed registration code is registered', () => {
  assert.equal(isRegistrationConsumed({ registrationCodeConsumedAt: new Date() }), true);
});

test('an application with neither consumed timestamp is not registered', () => {
  assert.equal(isRegistrationConsumed({}), false);
  assert.equal(
    isRegistrationConsumed({ registrationTokenConsumedAt: null, registrationCodeConsumedAt: null }),
    false,
  );
});

test('reissue-code refuses a registered vendor before it touches the secret or writes', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'app/api/admin/vendors/applications/[id]/reissue-code/route.ts'),
    'utf8',
  );
  const refuseAt = source.indexOf('isRegistrationConsumed(data)');
  assert.ok(refuseAt > 0, 'route must call isRegistrationConsumed');
  assert.ok(refuseAt < source.indexOf("getSecret('VENDOR_REGISTRATION_TOKEN_SECRET')"));
  assert.ok(refuseAt < source.indexOf('await ref.update('));
});
