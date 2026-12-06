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
const REDIRECT_VALUE = 'redirect+e2e@example.test';
// Signature change (F5): the resolver takes the request environment. These rows asserted the full
// list (live) or the redirect that wins off the hosted runtime, so they pass live.
const LIVE = { env: 'live' };
const ENV_KEYS = ['K_SERVICE', 'ADMIN_NOTICE_TEST_REDIRECT', 'ADMIN_EMAIL_ALLOWLIST'];

const NEXT_SERVER_STUB = {
  NextResponse: class {
    constructor(body, init) {
      this.body = body;
      this.status = init?.status ?? 200;
    }
    static json(body, init) {
      const response = new this(JSON.stringify(body), init);
      response.json = async () => body;
      return response;
    }
  },
};

function loadLib(name, cache = new Map()) {
  if (cache.has(name)) return cache.get(name).exports;
  const file = name.endsWith('/route') ? `${name}.ts` : `lib/${name}.ts`;
  const source = readFileSync(path.join(ROOT, file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  cache.set(name, mod);
  const localRequire = (spec) => {
    if (spec.startsWith('./')) return loadLib(spec.slice(2), cache);
    if (spec.startsWith('@/lib/')) return loadLib(spec.slice('@/lib/'.length), cache);
    if (spec === 'next/server') return NEXT_SERVER_STUB;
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
    assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], LIVE)], [
      'brad@inunu.net',
      '2027national@gmail.com',
    ]);
  });
});

test('local run with the variable returns only that address, allowlist included', () => {
  withEnv({ ADMIN_NOTICE_TEST_REDIRECT: REDIRECT_VALUE, ADMIN_EMAIL_ALLOWLIST: 'door@example.test' }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    for (const site of ['nos', 'saoc', 'both']) {
      assert.deepEqual([...resolveAdminNoticeRecipients(site, ['extra@example.test'], LIVE)], [REDIRECT_VALUE]);
    }
  });
});

test('local run without the variable is unchanged', () => {
  withEnv({ ADMIN_EMAIL_ALLOWLIST: 'door@example.test' }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    assert.deepEqual([...resolveAdminNoticeRecipients('saoc', [], LIVE)], [
      'brad@inunu.net',
      'info@saoc.co.za',
      'door@example.test',
    ]);
  });
});

test('a malformed redirect value is ignored rather than trusted', () => {
  withEnv({ ADMIN_NOTICE_TEST_REDIRECT: 'not-an-address' }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], LIVE)], [
      'brad@inunu.net',
      '2027national@gmail.com',
    ]);
  });
});

const ROUTE = 'app/api/dev/admin-notice-redirect/route';

test('probe route: hosted answers 404', () => {
  withEnv({ K_SERVICE: 'saoc', ADMIN_NOTICE_TEST_REDIRECT: REDIRECT_VALUE }, () => {
    assert.equal(loadLib(ROUTE).GET().status, 404);
  });
});

test('probe route: local unset or invalid is inactive', async () => {
  for (const env of [{}, { ADMIN_NOTICE_TEST_REDIRECT: 'nope' }]) {
    await withEnv(env, async () => {
      assert.deepEqual({ ...(await loadLib(ROUTE).GET().json()) }, { active: false });
    });
  }
});

test('probe route: local valid is active and never returns the address', async () => {
  await withEnv({ ADMIN_NOTICE_TEST_REDIRECT: REDIRECT_VALUE }, async () => {
    const response = loadLib(ROUTE).GET();
    assert.deepEqual({ ...(await response.json()) }, { active: true });
    assert.ok(!response.body.includes(REDIRECT_VALUE));
  });
});

test('an invalid redirect target is inactive and the normal list is used', async () => {
  const cases = [
    '2027national@gmail.com',
    '2027.national+x@gmail.com',
    'info+x@saoc.co.za',
    'INFO@saoc.co.za',
    'door+x@example.test',
    'plain@example.test',
  ];
  for (const value of cases) {
    await withEnv({ ADMIN_NOTICE_TEST_REDIRECT: value, ADMIN_EMAIL_ALLOWLIST: 'door@example.test' }, async () => {
      const { isAdminNoticeRedirectActive, resolveAdminNoticeRecipients } = loadLib('admin-recipients');
      assert.equal(isAdminNoticeRedirectActive(), false, value);
      assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], LIVE)], [
        'brad@inunu.net',
        '2027national@gmail.com',
        'door@example.test',
      ]);
      assert.deepEqual({ ...(await loadLib(ROUTE).GET().json()) }, { active: false });
    });
  }
});

test('a plus-address on the owner base is active', () => {
  withEnv({ ADMIN_NOTICE_TEST_REDIRECT: 'brad+e2e@inunu.net', ADMIN_EMAIL_ALLOWLIST: 'brad@inunu.net' }, () => {
    const { isAdminNoticeRedirectActive, resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    assert.equal(isAdminNoticeRedirectActive(), true);
    assert.deepEqual([...resolveAdminNoticeRecipients('saoc', [], LIVE)], ['brad+e2e@inunu.net']);
  });
});

test('the redirect wins for beta and local too, and unknown still gets nobody', () => {
  withEnv({ ADMIN_NOTICE_TEST_REDIRECT: REDIRECT_VALUE }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    for (const env of ['beta', 'local']) {
      assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], { env })], [REDIRECT_VALUE], env);
    }
    assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], { env: 'unknown' })], []);
  });
});

test('hosted beta gets Brad only, never the allowlist or Lee-Ann', () => {
  withEnv({ K_SERVICE: 'saoc', ADMIN_EMAIL_ALLOWLIST: 'door@example.test' }, () => {
    const { resolveAdminNoticeRecipients } = loadLib('admin-recipients');
    assert.deepEqual([...resolveAdminNoticeRecipients('nos', ['x@example.test'], { env: 'beta' })], ['brad@inunu.net']);
  });
});
