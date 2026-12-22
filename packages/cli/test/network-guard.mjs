// Loaded into a CLI child through NODE_OPTIONS --import: refuses any fetch to a host that is not loopback.
// The product's only request path is the global fetch (telemetry, update check, price check).
import { URL } from 'node:url';

const loopbackHosts = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);
const original = globalThis.fetch;

const target = (input) => {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return typeof input?.url === 'string' ? input.url : String(input);
};

globalThis.fetch = function guardedFetch(input, init) {
  let host = '';
  try { host = new URL(target(input)).hostname; } catch { host = ''; }
  if (!loopbackHosts.has(host)) {
    return Promise.reject(new TypeError(`network guard: refused a request to non-loopback host ${host || 'unknown'}`));
  }
  return original.call(this, input, init);
};
