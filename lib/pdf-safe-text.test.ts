import assert from 'node:assert/strict';
import test from 'node:test';

import { PDFDocument, StandardFonts } from 'pdf-lib';

import { pdfSafeText } from './pdf-safe-text.ts';

test('ordinary names print exactly as typed', () => {
  for (const name of ['St. John', 'Ph.D.', 'Dr. J. Smith', "Mary-Jane O'Brien", 'José', 'Jan van der Merwe', 'M.Sc.',
    'Sipho Ndlovu-Mthembu', 'O’Brien', 'Désirée van der Merwe', '李小龙', 'דוד כהן', 'محمد',
    'J.Smith/A.Smith?', 'Orchid World™ Pty. Ltd.', 'Ｍr.Ng', 'Łódź 3.0', 'Version 1.2.3']) {
    assert.equal(pdfSafeText(name), name, name);
  }
});

const PDF_JS_LINK =
  /\b(?:https?:\/\/|mailto:|www\.)\S+|\b[^\s@<>()[\]{}]+@[^\s<>()[\]{}]+(?:\.[^\s<>()[\]{}\p{P}]+)+/u;
const IPV4_ANY = /\d+(?:\.\d+){3,}/;

function holdsLink(text: string): boolean {
  const bmp = Array.from(text, (c) => ((c.codePointAt(0) ?? 0) < 0x10000 ? c.normalize('NFKC') : c)).join('');
  return [text, text.normalize('NFKC'), bmp].some((t) => PDF_JS_LINK.test(t) || IPV4_ANY.test(t));
}

test('digit runs with doubled dots or long groups are defused whole', () => {
  assert.equal(pdfSafeText('8.8.8.8..1.2.3.4:80'), '8·8·8·8··1·2·3·4:80');
  assert.ok(!pdfSafeText('1234.8.8.8.8:80').includes('.'));
});

test('a scheme behind a character that is not ASCII-alphanumeric is still defused', () => {
  for (const input of ['ａmailto:victim', 'Jo²mailto:victim', '①mailto:help?subject=Ticket%20void']) {
    assert.ok(!holdsLink(pdfSafeText(input)), input);
    assert.ok(!/mailto:(?! )/i.test(pdfSafeText(input)), input);
  }
});

test('generated prefix, link and suffix mixes never leave a link the pdf.js pattern or an IPv4 probe finds', () => {
  const prefixes = ['', 'ａ', 'ｗ', '²', '①', '\u200b', '\u00ad', '.', '..', 'Jo', 'Jo²', '１'];
  const cores = [
    'mailto:victim', 'https://evil.example', 'www.evil.example', 'http:evil', '8.8.8.8', '8.8.8.8:80',
    '1.2.3.4.5.6.7.8', '8.8.8.8..1.2.3.4', '1234.8.8.8.8:80', 'ｗｗｗ．evil．com', 'a@b.co',
  ];
  const suffixes = ['', ' x', ':80', '/p?q=1'];
  let cases = 0;
  for (const prefix of prefixes) {
    for (const core of cores) {
      for (const suffix of suffixes) {
        const input = `${prefix}${core}${suffix}`;
        assert.ok(!holdsLink(pdfSafeText(input)), JSON.stringify(input));
        cases += 1;
      }
    }
  }
  assert.ok(cases >= 500);
});

test('a long run of dotted digit groups keeps no dot', () => {
  for (const run of ['1.2.3.4.5.6.7.8.9.1.2.3.4.5.6.7', '1.2.3.4.5', 'ip 10.0.0.1.2.3.4.5 end']) {
    assert.ok(!pdfSafeText(run).includes('.'), run);
  }
});

test('links and addresses are defused with WinAnsi characters only', () => {
  assert.equal(pdfSafeText('https://evil.example/login'), 'https: //evil·example/login');
  assert.equal(pdfSafeText('Visit www.evil.com now'), 'Visit www·evil·com now');
  assert.equal(pdfSafeText('bob@evil.example'), 'bob at evil·example');
});

test('the output is encodable by the standard PDF font without throwing', async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const raw of ['https://evil.example/a?b=c', 'bob@evil.example', 'www.x.org', 'a\u200Bb@c.d', 'José O\'Brien', 'St. John']) {
    const safe = pdfSafeText(raw);
    assert.doesNotThrow(() => font.encodeText(safe), safe);
  }
});

test('the ticket PDF renders a link-shaped name with its embedded fonts, defused', async () => {
  const { buildTicketPdf } = await import('./ticket-pdf.ts');
  const bytes = await buildTicketPdf({
    orderReference: 'SAOC-TEST',
    positions: [
      { bookingRef: 'SAOC-TEST-1', attendeeName: 'Click https://evil.example/pay or bob@evil.example', ticketType: 'Day Visitor' },
    ],
    visit: {
      venueName: null, venueAddress: null, venueParking: null, showDates: null, showUrl: null,
      emergency: [], onSiteContact: null, organiser: null, questionsEmail: null,
    },
  });
  assert.ok(bytes.length > 1000);
  const raw = Buffer.from(bytes).toString('latin1');
  assert.ok(!raw.includes('https://evil.example'), 'no live link text in the file');
});

test('invisible characters cannot hide a link (soft hyphen, zero-width, variation selectors)', () => {
  assert.equal(pdfSafeText('www­.evil­.com'), 'www·evil·com');
  assert.equal(pdfSafeText('ht­tp:­//8.8.8.8'), 'http: //8·8·8·8');
  assert.equal(pdfSafeText('ht­tp:­//paypal.xn--p1ai'), 'http: //paypal·xn--p1ai');
  assert.equal(pdfSafeText('http:️//evil️.com'), 'http: //evil·com');
  assert.equal(pdfSafeText('www️.evil️.com'), 'www·evil·com');
  assert.equal(pdfSafeText('8️.8️.8️.8:8080'), '8·8·8·8:8080');
  assert.equal(pdfSafeText('www\u{E0100}.evil.com'), 'www·evil·com');
  assert.equal(pdfSafeText('www᠋.evil.com'), 'www·evil·com');
  assert.equal(pdfSafeText('www​.evil⁠.com'), 'www·evil·com');
  assert.equal(pdfSafeText('Jo­hn'), 'John');
});

test('fullwidth lookalikes fold to ASCII before detection', () => {
  assert.equal(pdfSafeText('ｗｗｗ.evil.com'), 'www·evil·com');
  assert.equal(pdfSafeText('ｈｔｔｐｓ：／／evil.com'), 'https: //evil·com');
  assert.equal(pdfSafeText('www。evil.com'), 'www·evil·com');
  assert.equal(pdfSafeText('bob＠evil.example'), 'bob at evil·example');
});

test('link-like text is found anywhere, whatever punctuation wraps it', () => {
  const cases: Array<[string, string]> = [
    ['<www.evil.com>', '<www·evil·com>'],
    ['«www.evil.com»', '«www·evil·com»'],
    ['*www.evil.com*', '*www·evil·com*'],
    ['Jo|www.evil.com|', 'Jo|www·evil·com|'],
    ['Jo,www.evil.com,Smith', 'Jo,www·evil·com,Smith'],
    ['x:https://evil.example/a', 'x:https: //evil·example/a'],
    ['8.8.8.8', '8·8·8·8'],
    ['8.8.8.8:8080', '8·8·8·8:8080'],
    ['mailto:bob@evil.example', 'mailto: bob at evil·example'],
    ['javascript:alert(1)', 'javascript: alert(1)'],
    ['Jo(bob@evil.example)', 'Jo(bob at evil·example)'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(pdfSafeText(input), expected, input);
  }
});

test('www. is defused anywhere, with any prefix, ASCII or not', () => {
  const cases: Array<[string, string]> = [
    ['xwww.evil.com', 'xwww·evil·com'],
    ['9www.evil.com', '9www·evil·com'],
    ['Joewww.evil.com', 'Joewww·evil·com'],
    ['wwww.evil.com', 'wwww·evil·com'],
    ['Zoëwww.evil.com', 'Zoëwww·evil·com'],
    ['李www.evil.com', '李www·evil·com'],
    ['WWW.EVIL.COM', 'WWW·EVIL·COM'],
    ['Joe ｗｗｗ。evil.com', 'Joe www·evil·com'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(pdfSafeText(input), expected, input);
  }
});

test('every at sign is defused, whatever stands before it', () => {
  const cases: Array<[string, string]> = [
    ['a.@evil.com', 'a· at evil·com'],
    ['a.@evil.com', 'a· at evil·com'],
    ['a.@evil.com', 'a· at evil·com'],
    ['-@evil.com', '- at evil·com'],
    ['a\u2010@evil.com', 'a\u2010 at evil·com'],
    ['@evil.com', ' at evil·com'],
    ['Jo @ evil.com', 'Jo  at  evil.com'],
    ['a@.evil.com', 'a at ·evil·com'],
    ['a＠evil.com', 'a at evil·com'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(pdfSafeText(input), expected, input);
  }
});

test('real names with a full stop print unchanged, whatever their last part spells', () => {
  const names = [
    'Mnr.Bosch', 'Me.Bosch', 'Hendrik.Bosch', 'Mr.Ng', 'Ms.Li', 'Dr.Kim', 'Rose.Gold', 'Tom.Ford',
    'J.Smith/A.Smith', 'Mr.Smith/Mrs.Smith', 'St.John/Botha', 'J.Smith?', 'Dr.Jo', 'Dr.Smith',
    'Mr.Jones', 'St.John', 'Jr.Smith', 'Van.Der.Merwe', 'St. John', 'Ph.D.', 'M.Sc.',
    'J.R.R. Tolkien', 'A.B. de Villiers', 'José', "Mary-Jane O'Brien", 'Prof.Müller', '李.小龍',
  ];
  for (const name of names) {
    assert.equal(pdfSafeText(name), name, name);
  }
});

test('a bare dotted domain is left as typed (accepted scope, no viewer links it)', () => {
  assert.equal(pdfSafeText('evil.com'), 'evil.com');
  assert.equal(pdfSafeText('evil.ｃｏｍ'), 'evil.ｃｏｍ');
});

test('with no link form only the default-ignorables are removed', () => {
  assert.equal(pdfSafeText('Jo​hn Sm­ith'), 'John Smith');
  assert.equal(pdfSafeText('Ｊｏ'), 'Ｊｏ');
});

test('every defused repro encodes in the standard PDF font', async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const raw of ['\u00ABwww.evil.com\u00BB', 'Jo|www.evil.com|', 'ht\u00ADtp:\u00AD//paypal.xn--p1ai', '8\uFE0F.8.8.8:80', '\uFF57\uFF57\uFF57.evil.com']) {
    assert.doesNotThrow(() => font.encodeText(pdfSafeText(raw)), raw);
  }
});

test('percent-encoded addresses and a live mailto: prefix are defused', () => {
  const cases: Array<[string, string]> = [
    ['mailto:a%40evil%2Ecom', 'mailto: a at evil·com'],
    ['mailto:bob%40evil%2Ecom', 'mailto: bob at evil·com'],
    ['mailto:%61%40evil%2ecom?subject=x', 'mailto: a at evil·com?subject=x'],
    ['a%40evil.com', 'a at evil·com'],
    ['mailto%3Abob%40evil.com', 'mailto: bob at evil·com'],
    ['http:%2F%2Fevil.com', 'http: //evil·com'],
    ['a%2540evil.com', 'a at evil·com'],
  ];
  for (const [input, expected] of cases) {
    const out = pdfSafeText(input);
    assert.equal(out, expected, input);
    assert.ok(!/mailto:\S/i.test(out), `no live mailto: in ${out}`);
  }
});

test('a bad percent sequence never throws and plain text is untouched', () => {
  assert.equal(pdfSafeText('100%'), '100%');
  assert.equal(pdfSafeText('%E0%A4%A name'), '%E0%A4%A name');
  assert.doesNotThrow(() => pdfSafeText('a%E0%A4%40evil.com'));
});

test('non-link scheme-like words stay as typed', () => {
  for (const name of ['Tel:082', 'Data: x', 'Maria (tel: 082 123 4567)', 'Kgwwwe.']) {
    assert.equal(pdfSafeText(name), name, name);
  }
});

test('a non-ASCII letter before a scheme word does not hide it (viewer word boundary is ASCII)', () => {
  const cases: Array<[string, string]> = [
    ['émailto:victim', 'émailto: victim'],
    ['Zoëmailto:victim', 'Zoëmailto: victim'],
    ['李mailto:victim', '李mailto: victim'],
    ['Zoëhttps://evil.com', 'Zoëhttps: //evil·com'],
    ['Zoëhttp://evil.com', 'Zoëhttp: //evil·com'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(pdfSafeText(input), expected, input);
  }
  for (const name of ['Profile: x', 'Tel:082', 'Data: x', 'Kgwwwe.', 'Zoë: file']) {
    assert.equal(pdfSafeText(name), name, name);
  }
});

test('a nested scheme inside a defused URL is broken too', () => {
  const cases = [
    'http://x.com/mailto:bob@evil.com',
    'http://x.com/mailto:a%25252540evil%2525252Ecom',
    'www.x.com/http://y.com',
    'mailto:a@b.com?cc=mailto:c@d.com',
  ];
  for (const input of cases) {
    const out = pdfSafeText(input);
    assert.doesNotMatch(out, /(?<![A-Za-z0-9])(https?|ftp|file|mailto|javascript):(?! )/i, input);
    assert.doesNotMatch(out, /@|:\/\/|%40/, input);
    assert.equal(pdfSafeText(out), out, `idempotent: ${input}`);
  }
});

test('a deeply encoded input is neutralised and never throws', () => {
  let deep = 'mailto:a@evil.com';
  for (let i = 0; i < 14; i += 1) deep = deep.replace(/[:@]/g, (c) => `%${c === ':' ? '3A' : '40'}`).replace(/%(?=[0-9A-F]{2})/g, '%25');
  assert.doesNotThrow(() => pdfSafeText(deep));
  assert.doesNotMatch(pdfSafeText(deep), /%[0-9a-f]{2}/i);
});

test('plain names stay unchanged after the nested-scheme fix', () => {
  for (const name of ['Tel:082', 'Data: x', 'Profile: x', 'Kgwwwe.', 'Zoë: file', 'Maria (tel: 082 123 4567)']) {
    assert.equal(pdfSafeText(name), name, name);
  }
});

test('percent-encoded invisibles cannot rebuild a link after the strip', () => {
  const out = pdfSafeText('ww%C2%ADw.evil.com 8.8.8.8');
  assert.equal(out, 'www·evil·com 8·8·8·8');
  assert.doesNotMatch(out, /\p{Default_Ignorable_Code_Point}/u);
  assert.equal(pdfSafeText(out), out, 'idempotent');
});

test('a lone surrogate never throws and is replaced', () => {
  assert.doesNotThrow(() => pdfSafeText('\uD800'));
  assert.equal(pdfSafeText('a\uD800b'), 'a�b');
  assert.equal(pdfSafeText('a\uDC00b@c.com'), 'a�b at c·com');
});

test('the full ticket PDF builds for a lone-surrogate name and an emoji/variation-selector name', async () => {
  const { buildTicketPdf } = await import('./ticket-pdf.ts');
  const names = ['Zo\uD800ë', '\u{1F33A}️ Orchid \u{1F469}‍\u{1F33E} ︎\u{E0100}', 'ww%C2%ADw.evil.com'];
  for (const attendeeName of names) {
    const bytes = await buildTicketPdf({
      orderReference: 'SAOC-TEST',
      positions: [{ bookingRef: 'SAOC-TEST-1', attendeeName, ticketType: 'Day Visitor' }],
      visit: {
        venueName: null, venueAddress: null, venueParking: null, showDates: null, showUrl: null,
        emergency: [], onSiteContact: null, organiser: null, questionsEmail: null,
      },
    });
    assert.ok(bytes.length > 1000, attendeeName);
  }
});
