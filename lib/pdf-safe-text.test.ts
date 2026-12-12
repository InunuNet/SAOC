import assert from 'node:assert/strict';
import test from 'node:test';

import { PDFDocument, StandardFonts } from 'pdf-lib';

import { pdfSafeText } from './pdf-safe-text.ts';

test('ordinary names print exactly as typed', () => {
  for (const name of ['St. John', 'Ph.D.', 'Dr. J. Smith', "Mary-Jane O'Brien", 'José', 'Jan van der Merwe', 'M.Sc.']) {
    assert.equal(pdfSafeText(name), name, name);
  }
});

test('links and addresses are defused with WinAnsi characters only', () => {
  assert.equal(pdfSafeText('https://evil.example/login'), 'https: //evil·example/login');
  assert.equal(pdfSafeText('Visit www.evil.com now'), 'Visit www·evil·com now');
  assert.equal(pdfSafeText('evil.co.za'), 'evil·co·za');
  assert.equal(pdfSafeText('bob@evil.example'), 'bob at evil·example');
});

test('the output is encodable by the standard PDF font without throwing', async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const raw of ['https://evil.example/a?b=c', 'bob@evil.example', 'www.x.org', 'a​b@c.d', 'José O\'Brien', 'St. John']) {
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
