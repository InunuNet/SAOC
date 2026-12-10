import assert from 'node:assert/strict';
import test from 'node:test';

import { AUTO_APPROVED_LABEL, isAutoApproved } from './vendor-auto-approval.ts';

test('the automatic label follows approvalSource, never a hand approval', () => {
  assert.equal(AUTO_APPROVED_LABEL, 'Approved automatically');
  assert.equal(isAutoApproved({ status: 'approved', approvalSource: 'automatic-on-submit' }), true);
  assert.equal(isAutoApproved({ status: 'approved' }), false, 'approved by hand: no source');
  assert.equal(isAutoApproved({ status: 'submitted', approvalSource: 'automatic-on-submit' }), false);
});
