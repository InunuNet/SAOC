import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { vendorRegisterDraftKey } from './vendor-register-draft-key';
import { isVendorRegisterLink, vendorRegisterView } from './vendor-register-gate';

// One browser, two vendors (a society secretary): A's session is still live when B's link opens.
test('A-then-B: a live session for A never hides the code check for B\'s link', () => {
  const view = vendorRegisterView({
    sessionUsable: true,
    businessNameParam: 'E2E e2el1211r5e Orchids',
    codeParam: '4821',
    switchRequested: false,
  });
  assert.equal(view, 'code-entry');
});

test('a live session with no link and no switch request still shows the form', () => {
  const view = vendorRegisterView({
    sessionUsable: true,
    businessNameParam: '',
    codeParam: '',
    switchRequested: false,
  });
  assert.equal(view, 'form');
});

test('asking to switch business shows the code entry even with a live session', () => {
  const view = vendorRegisterView({
    sessionUsable: true,
    businessNameParam: '',
    codeParam: '',
    switchRequested: true,
  });
  assert.equal(view, 'code-entry');
});

test('no usable session always shows the code entry', () => {
  const view = vendorRegisterView({
    sessionUsable: false,
    businessNameParam: '',
    codeParam: '',
    switchRequested: false,
  });
  assert.equal(view, 'code-entry');
});

test('a link needs a name and exactly four digits', () => {
  assert.equal(isVendorRegisterLink('Orchids', '4821'), true);
  assert.equal(isVendorRegisterLink('', '4821'), false);
  assert.equal(isVendorRegisterLink('Orchids', '482'), false);
  assert.equal(isVendorRegisterLink('Orchids', '48211'), false);
});

test('drafts are keyed by application only: B never reads A\'s draft, a reissued code keeps it', () => {
  assert.notEqual(vendorRegisterDraftKey('appA'), vendorRegisterDraftKey('appB'));
  assert.equal(vendorRegisterDraftKey('appA'), vendorRegisterDraftKey('appA'));
});

test('the register endpoint takes the application only from the verified session', () => {
  const source = readFileSync(path.join(process.cwd(), 'app/api/vendors/register/route.ts'), 'utf8');
  assert.match(source, /verification\.applicationId/);
  assert.doesNotMatch(source, /\b(body|rawBody|parsed\.value)\??\.(applicationId|vendorApplicationId|codeId)/);
  assert.match(source, /VENDOR_REGISTRATION_SESSION_COOKIE_NAME/);
});

test('a successful code check leaves the link and replaces the page, so the new session decides', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'components/vendors/VendorRegistrationCodeEntryForm.tsx'),
    'utf8',
  );
  assert.match(source, /router\.replace\(VENDOR_REGISTER_PATH\)/);
});

test('the page decides the view through vendorRegisterView, not the session alone', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'app/(nos)/national-show/vendors/register/page.tsx'),
    'utf8',
  );
  assert.match(source, /vendorRegisterView\(/);
});
