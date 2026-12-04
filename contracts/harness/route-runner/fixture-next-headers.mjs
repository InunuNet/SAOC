import './require-preload.mjs';
export const cookieJar = new Map();
export async function cookies() {
  return {
    get: (name) => (cookieJar.has(name) ? { name, value: cookieJar.get(name) } : undefined),
    set: (name, value) => { cookieJar.set(name, value); },
  };
}

// live-beta-split F4: lib/request-deploy-env.ts reads host headers to pick live or beta. The default
// is the beta host (sandbox); a check selects the environment with setRequestHost().
let requestHost = 'beta.saoc.co.za';
export function setRequestHost(host) { requestHost = host; }
export async function headers() {
  const bag = new Map([['host', requestHost]]);
  return { get: (name) => bag.get(String(name).toLowerCase()) ?? null };
}
