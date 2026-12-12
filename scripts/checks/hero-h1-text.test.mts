// Run: pnpm exec tsx --test scripts/checks/hero-h1-text.test.mts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { extractHeroH1Text } from './hero-h1-text.mts';

test('plain h1 with an em', () => {
  assert.equal(extractHeroH1Text('<h1 className="x">The <em>orchid</em> home</h1>'), 'The orchid home');
});

test('a commented-out old h1 is ignored', () => {
  const source = '{/* <h1>Old text</h1> */}\n// <h1>Older</h1>\n<h1>New text</h1>';
  assert.equal(extractHeroH1Text(source), 'New text');
});

test('two live h1 elements fail', () => {
  assert.throws(() => extractHeroH1Text('<h1>A</h1><h1>B</h1>'), /exactly one <h1>/);
});

test('thin space and no-break space are kept, not collapsed', () => {
  assert.equal(extractHeroH1Text('<h1>a b c</h1>'), 'a b c');
});

test('collapsible whitespace collapses and trims', () => {
  assert.equal(extractHeroH1Text('<h1>\n  a \t\n b\n</h1>'), 'a b');
});

test('named, decimal and hex entities decode', () => {
  assert.equal(extractHeroH1Text('<h1>caf&eacute; &#8217; &#x2019;</h1>'), 'café ’ ’');
});

test('a JSX expression fails', () => {
  assert.throws(() => extractHeroH1Text('<h1>{title}</h1>'), /JSX expression/);
});

test('// and /* */ inside the h1 text stay literal, like JSX', () => {
  assert.equal(extractHeroH1Text('<h1>\n  Grow // Show\n</h1>'), 'Grow // Show');
  assert.equal(extractHeroH1Text('<h1>a /* b */ c</h1>'), 'a /* b */ c');
});

test('https:// inside the h1 is unchanged', () => {
  assert.equal(extractHeroH1Text('<h1>See https://saoc.co.za now</h1>'), 'See https://saoc.co.za now');
});

test('a semicolon-less entity stays literal, a terminated one decodes', () => {
  assert.equal(extractHeroH1Text('<h1>Grow &amp Show &amp; Tell</h1>'), 'Grow &amp Show & Tell');
});

test('an expression comment inside the h1 is dropped', () => {
  assert.equal(extractHeroH1Text('<h1>a{/* note */}b</h1>'), 'ab');
});
