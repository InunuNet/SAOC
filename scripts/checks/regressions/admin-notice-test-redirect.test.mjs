// Regression test: ADMIN_NOTICE_TEST_REDIRECT sends every admin notice to one address, but only
// off the hosted runtime (K_SERVICE unset). Hosted: ignored. Local without the variable: unchanged.
// The real lib sources are transpiled in memory; no email, network or secret is touched.
//   node --test scripts/checks/regressions/admin-notice-test-redirect.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REDIRECT_VALUE = 'redirect-target@example.test';
const ENV_KEYS = ['K_SERVICE', 'ADMIN_NOTICE_TEST_REDIRECT', 'ADMIN_EMAIL_ALLOWLIST'];

function loadLib(name, cache = new Map()) {
  if (cache.has(name)) return cache.get(name).exports;
  const source = readFileSync(path.join(ROOT, 'lib', `${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  cache.set(name, mod);
  const localRequire = (spec) => {
    if (spec.startsWith('./')) return loadLib(spec.slice(2), cache);
    throw new Error(`unexpected import ${spec}`);
  };
  vm.runInNewContext(`(function (exports, require, module, process) {${outputText}\n})`, {})(
    mod.exports, localRequire, mod, process,
  );
  return mod.exports;
}

function withEnv(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('hosted runtime ignores the redirect variable', () => {
  withEnv({ K_SERVICE: 'saoc', ADMIN_NOTICE_TEST_REDIRECT: REDIRECT_VALUE }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    assert.deepEqual([...resolveAdminNoticeRecipients('nos')], [
      'brad@inunu.net',
      '2027national@gmail.com',
    ]);
  });
});

test('local run with the variable returns only that address, allowlist included', () => {
  withEnv({ ADMIN_NOTICE_TEST_REDIRECT: REDIRECT_VALUE, ADMIN_EMAIL_ALLOWLIST: 'door@example.test' }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    for (const site of ['nos', 'saoc', 'both']) {
      assert.deepEqual([...resolveAdminNoticeRecipients(site, ['extra@example.test'])], [REDIRECT_VALUE]);
    }
  });
});

test('local run without the variable is unchanged', () => {
  withEnv({ ADMIN_EMAIL_ALLOWLIST: 'door@example.test' }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    assert.deepEqual([...resolveAdminNoticeRecipients('saoc')], [
      'brad@inunu.net',
      'info@saoc.co.za',
      'door@example.test',
    ]);
  });
});

test('a malformed redirect value is ignored rather than trusted', () => {
  withEnv({ ADMIN_NOTICE_TEST_REDIRECT: 'not-an-address' }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    assert.deepEqual([...resolveAdminNoticeRecipients('nos')], [
      'brad@inunu.net',
      '2027national@gmail.com',
    ]);
  });
});
