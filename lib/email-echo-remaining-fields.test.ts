import assert from 'node:assert/strict';
import test from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';

import { renderWithMailOrigins } from './email.ts';
import { sendPlantEntryConfirmationEmail } from './plant-entry-confirmation.ts';
import { sendVendorApprovalConfirmationEmail } from './vendor-approval-confirmation.ts';

const LINKY = 'visit www.evil.example/login or a@evil.example';

interface Sent {
  react: ReactElement;
}

function capture() {
  const sent: Sent[] = [];
  return {
    sent,
    mailer: {
      send: async (args: Sent) => {
        sent.push(args);
      },
    },
  };
}

function render(react: ReactElement): string {
  return renderWithMailOrigins('live', () => renderToStaticMarkup(react));
}

test('plant entry confirmation neutralises a link in the class number', async () => {
  const { sent, mailer } = capture();
  await sendPlantEntryConfirmationEmail(
    {
      env: 'live',
      name: 'Pat',
      surname: 'Smith',
      societyName: 'Society',
      contactCell: '+27821234567',
      email: 'grower@example.com',
      growerCode: 'LM3-SS',
      plants: [
        {
          plantName: 'Disa',
          classNumber: LINKY,
          nationalShowJudging: true,
          saocJudging: false,
          plantId: 'LM3-SS-1',
        },
      ],
    },
    { mailer },
  );
  const html = render(sent[0].react);
  assert.ok(!html.includes('www.evil.example'), 'class number must not carry a live link');
  assert.ok(!html.includes('a@evil.example'), 'class number must not carry a live address');
});

test('vendor approval neutralises links in load-in and load-out slots', async () => {
  const { sent, mailer } = capture();
  await sendVendorApprovalConfirmationEmail(
    {
      env: 'live',
      businessName: 'Biz',
      contactPersonName: 'Pat',
      contactEmail: 'vendor@example.com',
      loadInSlot: LINKY,
      loadOutSlot: LINKY,
    },
    { mailer },
  );
  const html = render(sent[0].react);
  assert.ok(!html.includes('www.evil.example'), 'slots must not carry a live link');
  assert.ok(!html.includes('a@evil.example'), 'slots must not carry a live address');
});

test('vendor approval keeps absent slots as the not-specified label', async () => {
  const { sent, mailer } = capture();
  await sendVendorApprovalConfirmationEmail(
    {
      env: 'live',
      businessName: 'Biz',
      contactPersonName: 'Pat',
      contactEmail: 'vendor@example.com',
    },
    { mailer },
  );
  const props = sent[0].react.props as { loadInSlot: unknown; loadOutSlot: unknown };
  assert.equal(props.loadInSlot, null);
  assert.equal(props.loadOutSlot, null);
});
