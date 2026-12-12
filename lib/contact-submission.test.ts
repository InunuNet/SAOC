import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sendContactAcknowledgement } from './contact-submission.ts';

function capture() {
  const sent: Array<{ to: string; react: { props: { name: string; subject: string } } }> = [];
  const mailer = {
    send: async (args: { to: string; react: unknown }) => {
      sent.push(args as (typeof sent)[number]);
    },
  };
  return { sent, mailer };
}

for (const site of ['saoc', 'nos'] as const) {
  test(`${site} acknowledgement echoes a cleaned name and subject, not the links`, async () => {
    const { sent, mailer } = capture();
    await sendContactAcknowledgement(
      { name: 'Pat Smith http://evil.example/x', email: 'v@example.com', subject: 'Hello www.evil.com there', site, env: 'live' },
      { mailer },
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0].react.props.name, 'Pat Smith');
    assert.equal(sent[0].react.props.subject, 'Hello there');
  });

  test(`${site} acknowledgement leaves a normal name and subject unchanged`, async () => {
    const { sent, mailer } = capture();
    await sendContactAcknowledgement(
      { name: 'Lee-Ann Farrington', email: 'v@example.com', subject: 'Question about the show', site, env: 'live' },
      { mailer },
    );
    assert.equal(sent[0].react.props.name, 'Lee-Ann Farrington');
    assert.equal(sent[0].react.props.subject, 'Question about the show');
  });
}
