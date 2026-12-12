import assert from 'node:assert/strict';
import test from 'node:test';

import { HOSTNAME_EMAIL_PATTERN } from './single-email-address.ts';

test('a url or path in the domain part is refused', () => {
  for (const bad of ['a@https://evil.example/login', 'a@evil.example/login', 'a@evil:8080.com', 'a@nodot', 'a@-x.com.', 'a@b..com']) {
    assert.equal(HOSTNAME_EMAIL_PATTERN.test(bad), false, bad);
  }
});

test('ordinary addresses, plus-addressing and country domains pass', () => {
  for (const good of ['x+tag@mail.co.za', 'lee-ann@saoc.co.za', 'Jo.Smith@Example.COM', 'a_b@sub.domain.org']) {
    assert.equal(HOSTNAME_EMAIL_PATTERN.test(good), true, good);
  }
});
