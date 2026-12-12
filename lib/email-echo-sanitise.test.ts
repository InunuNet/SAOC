import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ECHO_LABEL_MAX_LENGTH,
  ECHO_NAME_MAX_LENGTH,
  ECHO_SUBJECT_MAX_LENGTH,
  sanitiseEchoedLabel,
  sanitiseEchoedName,
  sanitiseEchoedSubject,
} from './email-echo-sanitise.ts';

const ONE_DOT_LEADER = '․';
const FULLWIDTH_AT = '＠';
const SCHEME_COLON = '꞉';

/** What a reader sees: the look-alikes mapped back to the characters they stand for. */
function asReaderSees(value: string): string {
  return value
    .replaceAll(ONE_DOT_LEADER, '.')
    .replaceAll(FULLWIDTH_AT, '@')
    .replaceAll(SCHEME_COLON, ':');
}

test('nothing a mail client linkifies survives: no ASCII dot or at-sign, no scheme separator', () => {
  const inputs = [
    'evil.zip',
    'saoc.africa',
    'visit mysite.page now',
    '41.76.1.2',
    'https://x',
    'HTTP://UPPER.EXAMPLE/X',
    'a@b.com',
    'javascript:alert(1)',
    'mailto:a@b.com',
    'data:text/html,hi',
    'example[.]com',
    'www.evil.com',
    'evil。com',
    'evil．com',
    'ht​tps://evil.com',
  ];
  for (const input of inputs) {
    const out = sanitiseEchoedSubject(input);
    assert.ok(!out.includes('.'), `ascii dot in ${JSON.stringify(out)}`);
    assert.ok(!out.includes('@'), `ascii at in ${JSON.stringify(out)}`);
    assert.ok(!/:\/\//.test(out), `scheme separator in ${JSON.stringify(out)}`);
    assert.ok(!/(https?|javascript|data|mailto):/i.test(out), `scheme colon in ${JSON.stringify(out)}`);
  }
});

test('the reader still sees the same text', () => {
  for (const input of ['evil.zip', 'https://x', 'a@b.com', 'mailto:a@b.com']) {
    assert.equal(asReaderSees(sanitiseEchoedSubject(input)), input.replace('://', ': //'));
  }
});

test('real names keep every letter and every character reads the same', () => {
  const names = [
    'Hi.My name is Jan',
    'Dr.Jo',
    'M.Sc.',
    'Ph.D.',
    "St. John's",
    'Lee-Ann Farrington',
    "Mary O'Brien",
    'Dr. A. van der Merwe',
    'Zoë Müller',
    '李小龍',
    'orchids.co.za',
  ];
  for (const name of names) {
    assert.equal(asReaderSees(sanitiseEchoedName(name)), name);
    assert.equal(sanitiseEchoedName(name).replaceAll(ONE_DOT_LEADER, '').length, name.replaceAll('.', '').length);
  }
});

test('text with no link characters comes out unchanged', () => {
  for (const subject of ['Question about the show', 'Entry for Cymbidium class 4, please', 'Tickets: R150 each?']) {
    assert.equal(sanitiseEchoedSubject(subject), subject);
  }
});

test('empty stays empty, but a non-empty value never becomes empty', () => {
  assert.equal(sanitiseEchoedName(''), '');
  assert.equal(sanitiseEchoedSubject('   \n\t '), '');
  for (const input of ['.', '@', 'https://', 'a', '...']) {
    assert.notEqual(sanitiseEchoedName(input), '', input);
  }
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
  const label = sanitiseEchoedLabel('b'.repeat(500));
  assert.equal(Array.from(label).length, ECHO_LABEL_MAX_LENGTH);
  const exact = 'b'.repeat(ECHO_NAME_MAX_LENGTH);
  assert.equal(sanitiseEchoedName(exact), exact);
});

test('the cap never splits a character', () => {
  const out = sanitiseEchoedName('\u{1F338}'.repeat(200));
  assert.equal(Array.from(out).length, ECHO_NAME_MAX_LENGTH);
  assert.ok(!out.includes('�'));
});

test('markup is left for React to escape', () => {
  assert.equal(sanitiseEchoedSubject('<b>Hi</b>'), '<b>Hi</b>');
});

test('invisible characters inside the scheme separator cannot hide a link', () => {
  const out = sanitiseEchoedName('http­://2130706433');
  assert.equal(out, `http${SCHEME_COLON} //2130706433`);
  assert.ok(!/\p{Default_Ignorable_Code_Point}/u.test(out));
  assert.ok(!/:\/\//.test(out));
  assert.equal(sanitiseEchoedName(out), out, 'idempotent');
});

test('the scheme separator is broken with a visible space, never a joiner', () => {
  assert.equal(asReaderSees(sanitiseEchoedLabel('see https://x')), 'see https: //x');
  assert.ok(!sanitiseEchoedLabel('https://x').includes('⁠'));
});

test('a lone surrogate or emoji and variation selectors never throw', () => {
  assert.doesNotThrow(() => sanitiseEchoedName('\uD800'));
  assert.equal(sanitiseEchoedName('a\uD800b'), 'a�b');
  assert.equal(sanitiseEchoedName('\u{1F33A}️ Orchid'), '\u{1F33A} Orchid');
});

test('real names that hold no link print exactly as typed, bar the accepted dot swap', () => {
  const names = [
    'ŉ Plek Bpk.', 'Orchid World™ Pty. Ltd.', 'Dr. Ĳsselmeer', 'Nº 5 Ltd.', 'Mnr. Müller²',
    'Mr. Smith ½', 'Ⅱ. John', 'ﾀﾅｶ. Taro', '李 Ｍ. 先生',
  ];
  for (const name of names) {
    for (const sanitise of [sanitiseEchoedName, sanitiseEchoedSubject, sanitiseEchoedLabel]) {
      assert.equal(sanitise(name), name.replaceAll('.', ONE_DOT_LEADER), name);
    }
  }
});

test('a long dotted run of digits is defused in full', () => {
  const out = sanitiseEchoedLabel('1.2.3.4.5.6.7.8.9.1.2.3.4.5.6.7');
  assert.ok(!out.includes('.'), out);
});

test('a full-width scheme is folded and defused', () => {
  const out = sanitiseEchoedName('ｈｔｔｐ：//x');
  assert.ok(!/:\/\//.test(out) && !out.includes('@'));
});
