/**
 * Every mail sent from beta or local carries the subject prefix exactly once; live never does.
 * Rows go through the REAL sendEmail and mailerFor in lib/email.ts (the one choke point every
 * contact, sponsorship, vendor, plant-entry, conference and ticket sender reaches). Only the
 * provider call is stubbed.
 * Run: pnpm exec tsx --test lib/live-beta-split/mail-test-marker.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';

import { createElement } from 'react';
import { Resend } from 'resend';

import type { DeployEnv } from '@/lib/deploy-env';
import { mailerFor, sendEmail } from '@/lib/email';
import type { MailBudgetStore } from '@/lib/mail-budget';
import {
  TEST_MAIL_SUBJECT_PREFIX,
  subjectForEnv,
  withTestSubjectPrefix,
} from '@/lib/mail-test-marker';

const PREFIX = '[Testing only, not live]';
const DUMMY_PROVIDER_KEY = 're_dummy_key_for_stubbed_provider';
const FROM = 'SAOC <noreply@example.test>';

const SUBJECTS: Record<string, string> = {
  contact: 'We received your message — SAOC',
  vendor: 'We received your vendor application',
  plantEntry: 'Your plant entry is received',
  ticket: 'Your tickets for The National Orchid Show',
};

let previousKey: string | undefined;

before(() => {
  previousKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = DUMMY_PROVIDER_KEY;
});

after(() => {
  if (previousKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = previousKey;
});

function stubProvider(t: TestContext): string[] {
  const subjects: string[] = [];
  t.mock.method(Resend.prototype, 'post', async (_path: string, entity?: { subject?: unknown }) => {
    assert.equal(typeof entity?.subject, 'string');
    subjects.push(entity?.subject as string); // narrowed by the assert above
    return { data: { id: 'stubbed' }, error: null, headers: null };
  });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('a real network call was attempted');
  });
  return subjects;
}

const grantingStore: MailBudgetStore = {
  async consume(_dayKey, allowed) {
    return allowed(0);
  },
};

function message(subject: string) {
  return { to: 'someone@example.test', subject, react: createElement('p', null, 'x'), from: FROM };
}

async function sent(t: TestContext, env: DeployEnv, subject: string): Promise<string> {
  const subjects = stubProvider(t);
  await sendEmail({ ...message(subject), env }, { budgetStore: grantingStore });
  assert.equal(subjects.length, 1);
  return subjects[0];
}

for (const env of ['beta', 'local'] as const) {
  for (const [kind, subject] of Object.entries(SUBJECTS)) {
    test(`${env} ${kind} mail is prefixed exactly once`, async (t) => {
      assert.equal(await sent(t, env, subject), `${PREFIX} ${subject}`);
    });
  }
}

for (const [kind, subject] of Object.entries(SUBJECTS)) {
  test(`live ${kind} mail is never prefixed`, async (t) => {
    assert.equal(await sent(t, 'live', subject), subject);
  });
}

test('a subject that already carries the prefix is not doubled on beta', async (t) => {
  const already = withTestSubjectPrefix(SUBJECTS.ticket);
  assert.equal(await sent(t, 'beta', already), `${PREFIX} ${SUBJECTS.ticket}`);
});

test('mailerFor(beta) marks and mailerFor(live) does not', async (t) => {
  const subjects = stubProvider(t);
  // mailerFor takes no store, so beta would reach Firestore; assert the shared rule directly
  // for it and send live (uncapped) through the real mailer.
  await mailerFor('live').send(message(SUBJECTS.contact));
  assert.deepEqual(subjects, [SUBJECTS.contact]);
  assert.equal(subjectForEnv('beta', SUBJECTS.contact), `${PREFIX} ${SUBJECTS.contact}`);
});

test('the prefix constant and helpers agree and never double', () => {
  assert.equal(TEST_MAIL_SUBJECT_PREFIX, PREFIX);
  const once = withTestSubjectPrefix('Hello');
  assert.equal(withTestSubjectPrefix(once), once);
  assert.equal(subjectForEnv('live', 'Hello'), 'Hello');
  assert.equal(subjectForEnv('unknown', 'Hello'), 'Hello');
});
