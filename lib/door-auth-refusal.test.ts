import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyDoorResponse, DOOR_LOGIN_URL } from './door-auth-refusal';

test('the login URL returns to the door scanner', () => {
  assert.equal(DOOR_LOGIN_URL, '/admin/login?next=%2Fadmin%2Fdoor');
});

test('401 sends staff to sign in', () => {
  assert.equal(classifyDoorResponse(401, { success: false, code: 'not-authorized', error: 'Unauthorized' }), 'sign-in');
});

test('an auth 403 (coded or cross-site, uncoded) asks for a reload', () => {
  assert.equal(classifyDoorResponse(403, { success: false, code: 'not-authorized', error: 'Forbidden' }), 'reload');
  assert.equal(classifyDoorResponse(403, { error: 'Forbidden' }), 'reload');
  assert.equal(classifyDoorResponse(403, null), 'reload');
});

test('genuine ticket refusals keep their own message', () => {
  for (const code of ['not_show_day', 'wrong_day', 'already_checked_in']) {
    assert.equal(classifyDoorResponse(403, { success: false, code }), 'none');
    assert.equal(classifyDoorResponse(409, { success: false, code }), 'none');
  }
  assert.equal(classifyDoorResponse(200, { success: true }), 'none');
});

test('an auth refusal with an empty or unparseable body is still classified by status', () => {
  // The scanner passes null when res.json() throws (empty or non-JSON body).
  assert.equal(classifyDoorResponse(401, null), 'sign-in');
  assert.equal(classifyDoorResponse(401, undefined), 'sign-in');
  assert.equal(classifyDoorResponse(403, undefined), 'reload');
});
