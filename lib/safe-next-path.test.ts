import assert from 'node:assert/strict';
import { test } from 'node:test';

import { safeNextPath } from './safe-next-path.ts';

const CONTROL_CODE_LIMIT = 0x20;
const DELETE_CODE = 0x7f;

test('every C0 control character and DEL after a slash falls back', () => {
  for (let code = 0; code < CONTROL_CODE_LIMIT; code += 1) {
    const raw = `/${String.fromCharCode(code)}/evil.example`;
    assert.equal(safeNextPath(raw, '/'), '/', `U+${code.toString(16).padStart(4, '0')}`);
  }
  assert.equal(safeNextPath(`/${String.fromCharCode(DELETE_CODE)}/evil.example`, '/'), '/');
});

test('a TAB, CR, LF or NUL between the slashes never yields a protocol-relative target', () => {
  for (const raw of ['/\t/evil.example', '/\r/evil.example', '/\n/evil.example', '/\u0000/evil.example']) {
    const out = safeNextPath(raw, '/');
    assert.equal(new URL(out, 'https://site.example').host, 'site.example', JSON.stringify(raw));
  }
});

test('plain same-origin paths and hostile prefixes', () => {
  assert.equal(safeNextPath('/orchids/x', '/'), '/orchids/x');
  for (const raw of ['//evil.example', '/\\evil.example', 'https://evil.example', null, undefined, '']) {
    assert.equal(safeNextPath(raw, '/'), '/');
  }
});
