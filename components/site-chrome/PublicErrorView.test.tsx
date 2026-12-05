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
    for (const hidden of [SECRET, DIGEST, 'secretStackFrame']) {
      assert.ok(!html.includes(hidden), `leaked ${hidden}`);
    }
  });
}

test('global-error renders its own html and body', () => {
  const html = renderToStaticMarkup(<GlobalErrorDocument error={boom()} reset={noop} />);
  assert.ok(html.startsWith('<html'));
  assert.ok(html.includes('<body>'));
});
