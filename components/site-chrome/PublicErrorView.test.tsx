import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { GlobalErrorDocument } from '@/components/site-chrome/GlobalErrorDocument';
import MarketingError from '@/app/(marketing)/error';
import SharedError from '@/app/(shared)/error';
import { PUBLIC_ERROR_DIGEST_PATTERN, PublicErrorView, reportPublicError } from '@/components/site-chrome/PublicErrorView';
import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';
import { errorSiteForHostname } from '@/lib/public-error-site';

const SECRET = 'SECRET-DB-PASSWORD-hunter2';
const DIGEST = '4242424242';

function boom(): Error & { digest?: string } {
  const error: Error & { digest?: string } = new Error(SECRET);
  error.digest = DIGEST;
  error.stack = `Error: ${SECRET}\n    at secretStackFrame`;
  return error;
}

const noop = () => undefined;

const CASES: ReadonlyArray<readonly [string, () => string]> = [
  ['marketing error.tsx', () => renderToStaticMarkup(<MarketingError error={boom()} reset={noop} />)],
  ['global-error document', () => renderToStaticMarkup(<GlobalErrorDocument site="saoc" digest={DIGEST} reset={noop} />)],
  ['nos view', () => renderToStaticMarkup(<PublicErrorView site="nos" digest={DIGEST} reset={noop} />)],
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
  const html = renderToStaticMarkup(<PublicErrorView site="saoc" digest={DIGEST} reset={noop} />);
  assert.match(html, /data-public-error-code/);
  assert.ok(html.includes('Error 500'));
  assert.match(
    html,
    new RegExp(`\\(reference <span[^>]*data-public-error-reference[^>]*>${DIGEST}</span>\\)`),
  );
});

test('shows Error 500 alone when there is no digest', () => {
  const html = renderToStaticMarkup(
    <PublicErrorView site="saoc" reset={noop} />,
  );
  assert.ok(html.includes('Error 500'));
  assert.ok(!html.includes('reference'));
  assert.ok(!html.includes(SECRET));
});

test('hides a malformed digest', () => {
  for (const bad of ['has space', '<script>', 'x'.repeat(65), '', 'SECRET-PREVIEW-MARKER']) {
    const error: Error & { digest?: string } = new Error(SECRET);
    error.digest = bad;
    const html = renderToStaticMarkup(<PublicErrorView site="nos" digest={error.digest} reset={noop} />);
    assert.ok(html.includes('Error 500'));
    assert.ok(!html.includes('reference'), `shown: ${bad}`);
    assert.ok(!html.includes('script'), 'malformed digest leaked');
  }
});

test('global-error renders its own html and body', () => {
  const html = renderToStaticMarkup(<GlobalErrorDocument site="saoc" digest={DIGEST} reset={noop} />);
  assert.ok(html.startsWith('<html'));
  assert.ok(html.includes('<body>'));
});

test('a digest of SECRET-PREVIEW-MARKER is not rendered, a numeric or hex one is', () => {
  assert.equal(PUBLIC_ERROR_DIGEST_PATTERN.test('SECRET-PREVIEW-MARKER'), false);
  for (const ok of ['4242424242', '0a1b2c3d']) assert.equal(PUBLIC_ERROR_DIGEST_PATTERN.test(ok), true);
  const error: Error & { digest?: string } = new Error(SECRET);
  error.digest = 'SECRET-PREVIEW-MARKER';
  const html = renderToStaticMarkup(<PublicErrorView site="saoc" digest={error.digest} reset={noop} />);
  assert.ok(!html.includes('SECRET-PREVIEW-MARKER'));
});

test('every NOS host resolves to NOS, every SAOC or unknown host to SAOC', () => {
  for (const host of ['nos.saoc.co.za', 'beta.nos.saoc.co.za', 'nos.localhost']) {
    assert.equal(errorSiteForHostname(host), 'nos', host);
  }
  for (const host of ['saoc.co.za', 'beta.saoc.co.za', 'localhost', 'dev.saoc.co.za', 'evil.nos.example']) {
    assert.equal(errorSiteForHostname(host), 'saoc', host);
  }
});

test('global-error document renders the NOS page inside the NOS scope on a NOS host', () => {
  const Scope = ({ children }: { children: React.ReactNode }) => (
    <div data-test-nos-scope="">{children}</div>
  );
  const nos = renderToStaticMarkup(
    <GlobalErrorDocument NosScope={Scope} site="nos" digest={DIGEST} reset={noop} />,
  );
  assert.ok(nos.includes('data-test-nos-scope'));
  assert.ok(nos.includes('data-nos-hero'));
  const saoc = renderToStaticMarkup(
    <GlobalErrorDocument NosScope={Scope} site="saoc" digest={DIGEST} reset={noop} />,
  );
  assert.ok(!saoc.includes('data-test-nos-scope'));
  assert.ok(saoc.includes('data-page-hero'));
});

test('the unresolved first paint is neutral but never blank: heading, lede and a link home', () => {
  const shared = renderToStaticMarkup(<SharedError error={boom()} reset={noop} />);
  const global = renderToStaticMarkup(<GlobalErrorDocument digest={DIGEST} reset={noop} />);
  for (const html of [shared, global]) {
    assert.ok(html.includes(PUBLIC_ERROR_COPY.heading), 'heading');
    assert.ok(html.includes(PUBLIC_ERROR_COPY.lede), 'lede');
    assert.match(html, new RegExp(`<a[^>]*href="/"[^>]*>${PUBLIC_ERROR_COPY.homeLabel}</a>`));
    for (const chrome of ['data-page-hero', 'data-nos-hero', '<button', 'SECRET-DB']) {
      assert.ok(!html.includes(chrome), `first paint has ${chrome}`);
    }
  }
});

test('the console never receives a digest that fails the filter', () => {
  const lines: string[] = [];
  const keep = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const grab = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  console.log = console.info = console.warn = console.error = grab;
  try {
    const error: Error & { digest?: string } = new Error(SECRET);
    error.digest = 'SECRET-PREVIEW-MARKER';
    reportPublicError(error.digest);
    error.digest = DIGEST;
    reportPublicError(error.digest);
  } finally {
    Object.assign(console, keep);
  }
  const out = lines.join('\n');
  assert.ok(lines.length > 0, 'nothing was logged');
  assert.ok(!out.includes('SECRET-PREVIEW-MARKER'));
  assert.ok(!out.includes(SECRET));
  assert.ok(out.includes(DIGEST), 'a valid digest is still logged');
});

// The boundaries are hook-free, so calling one returns its element: read the prop it passes on.
function digestPassedOn(element: React.ReactElement<{ digest?: string; children?: React.ReactElement<{ digest?: string }> }>) {
  return element.props.children ? element.props.children.props.digest : element.props.digest;
}

test('every boundary passes undefined for an unfiltered digest and keeps a valid one', () => {
  const bad: Error & { digest?: string } = new Error(SECRET);
  bad.digest = 'SECRET-PREVIEW-MARKER';
  const good: Error & { digest?: string } = new Error(SECRET);
  good.digest = DIGEST;
  for (const Boundary of [MarketingError, SharedError]) {
    assert.equal(digestPassedOn(Boundary({ error: bad, reset: noop })), undefined, Boundary.name);
    assert.equal(digestPassedOn(Boundary({ error: good, reset: noop })), DIGEST, Boundary.name);
  }
});

// (nos)/error and global-error import stylesheets, which node's test runner cannot load: check
// their source passes the digest through the filter and never the raw value or the Error.
test('the stylesheet-importing boundaries filter the digest in source', () => {
  for (const file of ['app/(nos)/error.tsx', 'app/global-error.tsx']) {
    const source = readFileSync(path.join(__dirname, '..', '..', file), 'utf8');
    assert.ok(source.includes('digest={safeDigest(error.digest)}'), file);
    assert.ok(!/digest=\{error\.digest\}/.test(source), file);
    assert.ok(!/error=\{error\}|\.\.\.props/.test(source), file);
  }
});
