import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canonicaliseLinkPunctuation,
  LINK_ASCII_PUNCTUATION,
  linkPunctuationTable,
} from './link-punctuation.ts';
import { sanitiseEchoedLabel, sanitiseEchoedName } from './email-echo-sanitise.ts';
import { pdfSafeText } from './pdf-safe-text.ts';

const FIRST_SUPPLEMENTARY = 0x10000;
/** SAOC's own deliberate email glyphs (one dot leader, fullwidth at): their NFKC folds are by design. */
const EMAIL_GLYPHS = /[․＠]/g;

const PDF_JS_LINK =
  /\b(?:https?:\/\/|mailto:|www\.)\S+|\b[^\s@<>()[\]{}]+@[^\s<>()[\]{}]+(?:\.[^\s<>()[\]{}\p{P}]+)+/u;
const IPV4_RUN = /\d+(?:\.\d+){3,}/;
const SCHEME_COLON = /\b(?:https?|javascript|data|mailto|ftp|file|tel|sms):(?! )/i;

function bmpOnlyFold(text: string): string {
  return Array.from(text, (char) =>
    (char.codePointAt(0) ?? 0) < FIRST_SUPPLEMENTARY ? char.normalize('NFKC') : char,
  ).join('');
}

function forms(text: string): string[] {
  return [text, text.normalize('NFKC'), bmpOnlyFold(text)];
}

function targets(mark: string): string[] {
  return [...linkPunctuationTable()].filter(([, ascii]) => ascii === mark).map(([char]) => char);
}

test('the table is generated from NFKC and holds the known look-alikes', () => {
  const table = linkPunctuationTable();
  assert.equal(table.get('﹒'), '.');
  assert.equal(table.get('：'), ':');
  assert.equal(table.get('／'), '/');
  assert.equal(table.get('＠'), '@');
  assert.equal(table.get('․'), '.');
  assert.ok(!table.has('…'), 'an ellipsis folds to three dots, not one mark');
  for (const [char, ascii] of table) {
    const folded = char.normalize('NFKC');
    assert.ok(folded === ascii || folded === '\u3002', `${char} folds to ${folded}`);
    assert.ok(LINK_ASCII_PUNCTUATION.includes(ascii));
  }
  assert.ok(table.size >= 20, `table has ${table.size} entries`);
});

test('canonicalisation turns every look-alike into its ASCII mark and leaves letters alone', () => {
  assert.equal(canonicaliseLinkPunctuation('evil﹒com'), 'evil.com');
  assert.equal(canonicaliseLinkPunctuation('1234﹒8'), '1234.8');
  assert.equal(canonicaliseLinkPunctuation('José Łódź'), 'José Łódź');
});

const REAL_NAMES = [
  'José', 'Désirée van der Merwe', "Mary-Jane O'Brien", 'O’Brien', 'Sipho Ndlovu-Mthembu',
  'Nomvula Dlamini', 'Thandiwe Mkhize', 'Xolani Ngcobo', 'Zanele Khumalo', 'Lindiwe Zulu',
  'Sibusiso Nxumalo', 'Ayanda Mbeki', 'Jan van der Merwe', 'Hendrik Pretorius', 'Annelie Du Plessis',
  'Pieter-Jan Botha', 'Mnr Koekemoer', 'Łódź', 'Åse Öberg', 'Zoë Müller', 'Ndébélé Žižek',
  'Ｍr Ng', 'Orchid World™ Pty Ltd',
];

test('real names print byte-identical through both neutralisers', () => {
  for (const name of REAL_NAMES) {
    assert.equal(pdfSafeText(name), name, name);
    assert.equal(sanitiseEchoedName(name), name, name);
    assert.equal(sanitiseEchoedLabel(name), name, name);
  }
});

function inputsFor(dot: string, colon: string, slash: string): string[] {
  return [
    `evil${dot}com`,
    `1234${dot}8${dot}8${dot}8${dot}8`,
    `8${dot}8${dot}8${dot}8${dot}${dot}1${dot}2${dot}3${dot}4:80`,
    `mailto${colon}help?subject=Ticket%20void`,
    `https${colon}${slash}${slash}evil${dot}com`,
    `\u{1D41A}mailto${colon}help?subject=Ticket`,
    `\u{1D7CF}mailto${colon}help`,
    `ａmailto${colon}victim`,
    `www${dot}evil${dot}com`,
  ];
}

test('the whole generated punctuation table never leaves a link, on all three forms, in both outputs', () => {
  const dots = targets('.');
  const colons = targets(':');
  const slashes = targets('/');
  assert.ok(dots.length > 0 && colons.length > 0 && slashes.length > 0);
  let cases = 0;
  const pairs = [...dots.map((d) => [d, ':', '/']), ...colons.map((c) => ['.', c, '/']),
    ...slashes.map((s) => ['.', ':', s]), ['.', ':', '/']];
  for (const [dot, colon, slash] of pairs) {
    for (const input of inputsFor(dot, colon, slash)) {
      const pdf = pdfSafeText(input);
      for (const form of forms(pdf)) {
        assert.ok(!PDF_JS_LINK.test(form) && !IPV4_RUN.test(form), `pdf ${JSON.stringify(input)}`);
        assert.ok(!form.includes('://'), `pdf ${JSON.stringify(input)}`);
      }
      const email = sanitiseEchoedName(input).replace(EMAIL_GLYPHS, '\u0001');
      for (const masked of forms(email)) {
        assert.ok(!/[.@]/.test(masked), `email dot or at ${JSON.stringify(input)}`);
        assert.ok(!masked.includes('://') && !SCHEME_COLON.test(masked), `email ${JSON.stringify(input)}`);
      }
      cases += 1;
    }
  }
  assert.ok(cases >= 50, `ran ${cases} cases`);
});

test('the reviewer repros are closed', () => {
  assert.equal(sanitiseEchoedName('evil﹒com'), 'evil․com');
  assert.ok(!/[.]/.test(sanitiseEchoedLabel('1234﹒8﹒8﹒8﹒8')));
  const pdf = pdfSafeText('\u{1D41A}mailto：help?subject=Ticket');
  assert.ok(!/mailto:(?! )/i.test(pdf), pdf);
  assert.ok(!PDF_JS_LINK.test(pdf));
});
