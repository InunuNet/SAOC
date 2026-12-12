import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ECHO_NAME_MAX_LENGTH,
  ECHO_SUBJECT_MAX_LENGTH,
  sanitiseEchoedName,
  sanitiseEchoedSubject,
} from './email-echo-sanitise.ts';

test('real names come out unchanged', () => {
  for (const name of ['Lee-Ann Farrington', 'J. Smith', "Mary O'Brien", 'Dr. A. van der Merwe', 'Mr.Smith', 'e.g. Pat']) {
    assert.equal(sanitiseEchoedName(name), name);
  }
});

test('real subjects without links come out unchanged', () => {
  for (const subject of ['Question about the show', 'Entry for Cymbidium class 4, please', 'Tickets: R150 each?']) {
    assert.equal(sanitiseEchoedSubject(subject), subject);
  }
});

test('URLs are removed from a subject', () => {
  assert.equal(sanitiseEchoedSubject('Claim now https://evil.example.com/pay?id=1 today'), 'Claim now today');
  assert.equal(sanitiseEchoedSubject('see www.evil.co.za now'), 'see now');
  assert.equal(sanitiseEchoedSubject('go to evil.xyz'), 'go to');
  assert.equal(sanitiseEchoedSubject('visit bad.example/login now'), 'visit now');
  assert.equal(sanitiseEchoedSubject('HTTP://UPPER.EXAMPLE/X'), '');
});

test('a link in a name is removed and an email address is removed', () => {
  assert.equal(sanitiseEchoedName('Your ticket was cancelled http://x.io/a call 0821234567'), 'Your ticket was cancelled call 0821234567');
  assert.equal(sanitiseEchoedName('Pat pat@evil.com'), 'Pat');
});

test('invisible characters cannot hide a link', () => {
  assert.equal(sanitiseEchoedSubject('see www​.evil.com now'), 'see now');
});

test('unicode names are kept', () => {
  for (const name of ['Zoë Müller', 'Nokuthula Dlamini-Ñuñez', '李小龍', 'Émile 🌸']) {
    assert.equal(sanitiseEchoedName(name), name);
  }
});

test('an empty or blank value stays empty', () => {
  assert.equal(sanitiseEchoedName(''), '');
  assert.equal(sanitiseEchoedSubject('   \n\t '), '');
});

test('whitespace is collapsed', () => {
  assert.equal(sanitiseEchoedName('  Pat \n\n  Smith\t'), 'Pat Smith');
});

test('a very long value is capped with an ellipsis, within the limit', () => {
  const name = sanitiseEchoedName('a'.repeat(500));
  assert.equal(Array.from(name).length, ECHO_NAME_MAX_LENGTH);
  assert.ok(name.endsWith('…'));
  const subject = sanitiseEchoedSubject('word '.repeat(200));
  assert.ok(Array.from(subject).length <= ECHO_SUBJECT_MAX_LENGTH);
  assert.ok(subject.endsWith('…'));
  const exact = 'b'.repeat(ECHO_NAME_MAX_LENGTH);
  assert.equal(sanitiseEchoedName(exact), exact);
});

test('the cap never splits a character', () => {
  const out = sanitiseEchoedName('🌸'.repeat(200));
  assert.equal(Array.from(out).length, ECHO_NAME_MAX_LENGTH);
  assert.ok(!out.includes('�'));
});

test('markup is left for React to escape, and a link inside it takes the rest of its token', () => {
  assert.equal(sanitiseEchoedSubject('<b>Hi</b>'), '<b>Hi</b>');
  assert.equal(sanitiseEchoedSubject('<a href="http://evil.com/x">click</a>'), '<a href="');
});
