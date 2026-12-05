import assert from 'node:assert/strict';
import test from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { GlobalErrorDocument } from '@/components/site-chrome/GlobalErrorDocument';
import MarketingError from '@/app/(marketing)/error';
import SharedError from '@/app/(shared)/error';
import { PublicErrorView } from '@/components/site-chrome/PublicErrorView';
import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';

const SECRET = 'SECRET-DB-PASSWORD-hunter2';
const DIGEST = 'digest-4242';

function boom(): Error & { digest?: string } {
  const error: Error & { digest?: string } = new Error(SECRET);
  error.digest = DIGEST;
  error.stack = `Error: ${SECRET}\n    at secretStackFrame`;
  return error;
}

const noop = () => undefined;

const CASES: ReadonlyArray<readonly [string, () => string]> = [
  ['marketing error.tsx', () => renderToStaticMarkup(<MarketingError error={boom()} reset={noop} />)],
  ['shared error.tsx', () => renderToStaticMarkup(<SharedError error={boom()} reset={noop} />)],
  ['global-error document', () => renderToStaticMarkup(<GlobalErrorDocument error={boom()} reset={noop} />)],
  ['nos view', () => renderToStaticMarkup(<PublicErrorView site="nos" error={boom()} reset={noop} />)],
];

for (const [name, render] of CASES) {
  test(`${name} renders the heading, Try again and Home, and never the error`, () => {
    const html = render();
    assert.ok(html.includes(PUBLIC_ERROR_COPY.heading), 'heading');
    assert.ok(html.includes(PUBLIC_ERROR_COPY.lede), 'lede');
    assert.match(html, new RegExp(`<button[^>]*>${PUBLIC_ERROR_COPY.retryLabel}</button>`));
    assert.match(html, new RegExp(`<a[^>]*href="/"[^>]*>${PUBLIC_ERROR_COPY.homeLabel}</a>`));
    for (const hidden of [SECRET, 'secretStackFrame']) {
      assert.ok(!html.includes(hidden), `leaked ${hidden}`);
    }
  });
}

test('shows the error number and a valid digest as the reference', () => {
  const html = renderToStaticMarkup(<PublicErrorView site="saoc" error={boom()} reset={noop} />);
  assert.match(html, /data-public-error-code/);
  assert.ok(html.includes('Error 500'));
  assert.match(
    html,
    new RegExp(`\\(reference <span[^>]*data-public-error-reference[^>]*>${DIGEST}</span>\\)`),
  );
});

test('shows Error 500 alone when there is no digest', () => {
  const html = renderToStaticMarkup(
    <PublicErrorView site="saoc" error={new Error(SECRET)} reset={noop} />,
  );
  assert.ok(html.includes('Error 500'));
  assert.ok(!html.includes('reference'));
  assert.ok(!html.includes(SECRET));
});

test('hides a malformed digest', () => {
  for (const bad of ['has space', '<script>', 'x'.repeat(65), '']) {
    const error: Error & { digest?: string } = new Error(SECRET);
    error.digest = bad;
    const html = renderToStaticMarkup(<PublicErrorView site="nos" error={error} reset={noop} />);
    assert.ok(html.includes('Error 500'));
    assert.ok(!html.includes('reference'), `shown: ${bad}`);
    assert.ok(!html.includes('script'), 'malformed digest leaked');
  }
});

test('global-error renders its own html and body', () => {
  const html = renderToStaticMarkup(<GlobalErrorDocument error={boom()} reset={noop} />);
  assert.ok(html.startsWith('<html'));
  assert.ok(html.includes('<body>'));
});
