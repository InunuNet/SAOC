import assert from 'node:assert/strict';
import test from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';

import { renderWithMailOrigins } from './email.ts';
import { sendPlantEntryAdminNoticeEmail } from './plant-entry-admin-notice.ts';
import {
  sendPlantEntryConfirmationEmail,
  type PlantEntryConfirmationInput,
} from './plant-entry-confirmation.ts';
import {
  PLANT_ENTRY_DECLARATION,
  PLANT_ENTRY_EMAIL_HEADING,
  PLANT_ENTRY_TERMS_HEADING,
} from './plant-entry-copy.ts';

interface Sent {
  to: string;
  subject: string;
  react: ReactElement;
  from?: string;
  site?: string;
}

function fakeMailer(failFor?: string) {
  const sent: Sent[] = [];
  return {
    sent,
    mailer: {
      send: async (args: Sent) => {
        if (args.to === failFor) throw new Error('send failed');
        sent.push(args);
      },
    },
  };
}

const INPUT: PlantEntryConfirmationInput = {
  env: 'live',
  name: 'Lee-Ann',
  surname: 'McCleland',
  societyName: 'Walker Bay Orchid Society',
  contactCell: '+27821234567',
  email: 'grower@example.com',
  growerCode: 'LM3-SS',
  plants: [
    { plantName: 'Disa uniflora', classNumber: '12', nationalShowJudging: true, saocJudging: false, plantId: 'LM3-SS-1' },
    { plantName: 'Paph Test', classNumber: '7a', nationalShowJudging: false, saocJudging: true, plantId: 'LM3-SS-2' },
  ],
};

test('confirmation goes to the grower address only, with her heading as subject', async () => {
  const { sent, mailer } = fakeMailer();
  await sendPlantEntryConfirmationEmail(INPUT, { mailer });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'grower@example.com');
  assert.equal(sent[0].subject, PLANT_ENTRY_EMAIL_HEADING);
  assert.equal(sent[0].site, 'nos');
});

test('confirmation body carries her heading, the grower code, every plant id, terms and declaration', async () => {
  const { sent, mailer } = fakeMailer();
  await sendPlantEntryConfirmationEmail(INPUT, { mailer });
  const html = renderWithMailOrigins('live', () => renderToStaticMarkup(sent[0].react));
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
  for (const piece of [
    PLANT_ENTRY_EMAIL_HEADING,
    PLANT_ENTRY_TERMS_HEADING,
    'Dear Lee-Ann,',
    'LM3-SS',
    'LM3-SS-1',
    'LM3-SS-2',
    'Disa uniflora',
    'Paph Test',
    'Walker Bay Orchid Society',
  ]) {
    assert.ok(text.includes(piece), piece);
  }
  assert.ok(text.replace(/\s+/g, ' ').includes(PLANT_ENTRY_DECLARATION.replace(/\s+/g, ' ').slice(0, 40)));
});

test('a send failure is thrown to the caller, never swallowed here', async () => {
  const { mailer } = fakeMailer('grower@example.com');
  await assert.rejects(sendPlantEntryConfirmationEmail(INPUT, { mailer }), /send failed/);
});

test('admin notice: entry id only, never the grower name, cell or address', async () => {
  const previous = process.env.ADMIN_EMAIL_ALLOWLIST;
  process.env.ADMIN_EMAIL_ALLOWLIST = 'admin@example.org';
  try {
    const { sent, mailer } = fakeMailer();
    await sendPlantEntryAdminNoticeEmail({ growerCode: 'LM3-SS', env: 'live' }, { mailer });
    assert.ok(sent.length >= 1);
    assert.ok(!sent.some((mail) => mail.to === INPUT.email));
    for (const mail of sent) {
      assert.equal(mail.subject, PLANT_ENTRY_EMAIL_HEADING);
      const html = renderWithMailOrigins('live', () => renderToStaticMarkup(mail.react));
      assert.ok(html.includes('LM3-SS'));
      for (const pii of ['Lee-Ann', 'McCleland', '+27821234567', 'grower@example.com']) {
        assert.ok(!html.includes(pii), pii);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.ADMIN_EMAIL_ALLOWLIST;
    else process.env.ADMIN_EMAIL_ALLOWLIST = previous;
  }
});

test('admin notice: one failing recipient does not stop the others', async () => {
  const previous = process.env.ADMIN_EMAIL_ALLOWLIST;
  process.env.ADMIN_EMAIL_ALLOWLIST = 'a@example.org,b@example.org';
  try {
    const { sent, mailer } = fakeMailer('a@example.org');
    await sendPlantEntryAdminNoticeEmail({ growerCode: 'LM3-SS', env: 'live' }, { mailer }).catch(() => undefined);
    assert.ok(sent.some((mail) => mail.to === 'b@example.org'));
  } finally {
    if (previous === undefined) delete process.env.ADMIN_EMAIL_ALLOWLIST;
    else process.env.ADMIN_EMAIL_ALLOWLIST = previous;
  }
});

test('the displayed email is neutralised in the body while To: stays the raw address', async () => {
  const { sent, mailer } = fakeMailer();
  await sendPlantEntryConfirmationEmail({ ...INPUT, email: 'grower@example.com' }, { mailer });
  assert.equal(sent[0].to, 'grower@example.com');
  const html = renderWithMailOrigins('live', () => renderToStaticMarkup(sent[0].react));
  assert.ok(!html.includes('grower@example.com'), 'raw address must not appear in the body');
  assert.ok(html.includes('grower＠example․com'));
});

test('a long address (110 a-s plus a domain) is shown whole in the body, still neutralised', async () => {
  const { sent, mailer } = fakeMailer();
  const longEmail = `${'a'.repeat(110)}@example.com`;
  await sendPlantEntryConfirmationEmail({ ...INPUT, email: longEmail }, { mailer });
  assert.equal(sent[0].to, longEmail);
  const html = renderWithMailOrigins('live', () => renderToStaticMarkup(sent[0].react));
  assert.ok(html.includes(`${'a'.repeat(110)}＠example․com`), 'the whole address is shown');
  assert.ok(!html.includes(longEmail), 'raw address must not appear in the body');
  assert.ok(!html.includes('…'), 'no ellipsis cut');
});
