import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildTicketPdf } from './ticket-pdf';

const FIXTURE_PATH = '.agent/memory/project/specs/ticket-pdf/goldens/fixture-order.json';
const POPPLER_MISSING_STATUS = 127;

type Fixture = Parameters<typeof buildTicketPdf>[0];

function pageText(pdfPath: string, page: number): string {
  const run = spawnSync('pdftotext', ['-f', String(page), '-l', String(page), '-layout', pdfPath, '-'], {
    encoding: 'utf8',
  });
  assert.notEqual(run.status, POPPLER_MISSING_STATUS, 'pdftotext (poppler) is required');
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test('each ticket footer prints that ticket own booking ref, never the order reference', async () => {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture;
  const pdf = await buildTicketPdf(fixture, { testMode: false });
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'saoc-footer-')), 'order.pdf');
  writeFileSync(file, pdf);
  fixture.positions.forEach((position, index) => {
    const text = pageText(file, index + 1);
    assert.ok(text.includes(`Order ${position.bookingRef}`), `page ${index + 1} footer shows own ref`);
    if (index > 0) {
      assert.ok(!text.includes(fixture.orderReference ?? ''), `page ${index + 1} hides order ref`);
    }
  });
});
