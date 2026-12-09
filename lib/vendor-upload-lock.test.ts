import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decidePhotoLink } from './vendor-photo-link-eligibility.ts';
import { resolveVendorPhotoResumeState } from './vendor-photo-resume-gate.ts';
import { mintVendorPhotoResumeToken } from './vendor-photo-resume-token.ts';
import { acceptsMarketingUploads, isUploadLockedStatus } from './vendor-upload-lock.ts';
import { withPaymentLinkEmailCleared } from './vendor-auto-approval.ts';

const AUTO = 'automatic-on-submit';

describe('upload lock with automatic approval (round 1 F2)', () => {
  it('keeps an auto-approved submission open, as submitted was', () => {
    assert.equal(isUploadLockedStatus('approved', AUTO), false);
    assert.equal(acceptsMarketingUploads('approved', AUTO), true);
    assert.equal(acceptsMarketingUploads('submitted'), true);
  });

  it('still locks an admin approval, a rejection, and an approval with no source', () => {
    assert.equal(isUploadLockedStatus('approved', 'admin-review'), true);
    assert.equal(isUploadLockedStatus('approved'), true);
    assert.equal(isUploadLockedStatus('rejected', AUTO), true);
    assert.equal(isUploadLockedStatus('rejected'), true);
  });

  it('offers a photo link for an auto-approved submission, not an admin-approved one', () => {
    assert.deepEqual(
      decidePhotoLink({ status: 'approved', approvalSource: AUTO, uploadedProductPhotoCount: 0 }),
      { ok: true },
    );
    assert.deepEqual(
      decidePhotoLink({ status: 'approved', uploadedProductPhotoCount: 0 }),
      { ok: false, reason: 'locked' },
    );
  });

  it('the photo-resume link works for an auto-approved submission', async () => {
    const secret = 'unit-test-secret';
    const now = new Date('2026-12-09T10:00:00Z');
    const { token } = mintVendorPhotoResumeToken({ vendorSubmissionId: 'sub1', secret, now });
    const load = (approvalSource?: string) => async () => ({ status: 'approved', approvalSource });
    const open = await resolveVendorPhotoResumeState({
      token,
      secret,
      now,
      loadSubmission: load(AUTO),
    });
    assert.equal(open.kind, 'upload');
    const closed = await resolveVendorPhotoResumeState({
      token,
      secret,
      now,
      loadSubmission: load(undefined),
    });
    assert.equal(closed.kind, 'invalid');
  });
});

describe('withPaymentLinkEmailCleared', () => {
  const failedAt = new Date('2026-12-09T10:00:00Z');
  const row = { id: 'a', status: 'approved' as const, standPaymentLinkEmailFailedAt: failedAt };

  it('clears the flag on the matching row only', () => {
    assert.equal(withPaymentLinkEmailCleared(row, 'a').standPaymentLinkEmailFailedAt, null);
    assert.equal(withPaymentLinkEmailCleared(row, 'b'), row);
  });
});
