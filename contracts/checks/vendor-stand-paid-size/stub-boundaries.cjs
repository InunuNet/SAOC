'use strict';
// Module-loader stubs for check-paid-size.mjs. tsx loads the app's .ts and .tsx files as CommonJS,
// so the loader hook is Module._load: it replaces only the I/O boundaries the two admin vendor
// pages import (Firestore and its init, the admin session guard, the request host environment, the
// show-window lookup and the application lookup). Every other module, including the lib functions
// and the components, stays real. Any other firebase-admin import resolves to a module that throws
// on use, so an unstubbed Firestore or admin access fails the check loudly. The stubs read their
// data from globalThis.__standPageFixture, set by the check.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS loader hook
const Module = require('node:module');

const fixture = () => globalThis.__standPageFixture;

function snapshotOf(collection, id) {
  const data = fixture().collections[collection]?.[id];
  return { exists: data !== undefined, id, data: () => data };
}

function fakeFirestore() {
  return {
    collection(name) {
      return {
        doc(id) {
          return {
            get: async () => {
              fixture().reads.push(`${name}/${id}`);
              return snapshotOf(name, id);
            },
          };
        },
        orderBy() {
          return this;
        },
        get: async () => {
          fixture().reads.push(`${name}/*`);
          const ids = Object.keys(fixture().collections[name] ?? {});
          return { docs: ids.map((id) => snapshotOf(name, id)) };
        },
      };
    },
  };
}

const session = { ok: true, decodedToken: { uid: 'admin-fixture' } };

const STUBS = {
  '@/lib/firebase-admin': {
    initAdmin: () => ({ fake: true }),
    getStorageBucketName: () => {
      throw new Error('unstubbed storage access in the paid-size check');
    },
  },
  'firebase-admin/firestore': { getFirestore: fakeFirestore },
  '@/lib/admin-auth': { getAdminSession: async () => session, hasCapability: () => true },
  // Round 1 F7: the vendors page also asks the strict capability check; same signature as the real one.
  '@/lib/admin-page-guard': {
    requireAdminPage: async () => session,
    strictCapabilityAllowed: async (_decodedToken, _capability) => true,
  },
  '@/lib/request-deploy-env': {
    requestHostContext: async () => ({ env: fixture().env, host: 'fixture.invalid' }),
  },
  '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => () => null },
  '@/lib/vendor-submission-application': { findApplicationForSubmission: async () => null },
};

const unstubbed = (request) =>
  new Proxy({}, {
    get(_target, key) {
      if (key === '__esModule') return false;
      throw new Error(`unstubbed ${request} access in the paid-size check (${String(key)})`);
    },
  });

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (Object.hasOwn(STUBS, request)) return { __esModule: true, ...STUBS[request] };
  if (request === 'firebase-admin' || request.startsWith('firebase-admin/')) {
    return unstubbed(request);
  }
  return originalLoad.call(this, request, parent, isMain);
};
