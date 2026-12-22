// Loaded into every test process by the test runner (scripts/test.mjs sets it in NODE_OPTIONS, so the CLI
// children those tests spawn load it too): refuses any connection to a host that is not loopback.
// fetch, node:http, node:https and node:tls all open their connections through node:net, so one check on
// net.Socket#connect covers them; fetch is also wrapped so its refusal names the host.
import net from 'node:net';
import { URL } from 'node:url';

const marker = Symbol.for('aiplanaudit.test.processNetworkGuard');

if (!globalThis[marker]) {
  globalThis[marker] = true;
  const loopbackNames = new Set(['localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1']);
  const isLoopback = (host) => {
    if (host === undefined || host === null || host === '') return true; // Node's own default is localhost.
    const name = String(host).toLowerCase();
    if (loopbackNames.has(name)) return true;
    if (net.isIPv4(name)) return name.startsWith('127.');
    if (name.startsWith('::ffff:')) return name.slice('::ffff:'.length).startsWith('127.');
    return false;
  };
  const refusal = (host) => new Error(`network guard: refused a connection to non-loopback host ${host}`);

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    let host;
    let local = false;
    if (first !== null && typeof first === 'object') {
      if (typeof first.path === 'string') local = true;
      host = first.host;
    } else if (typeof first === 'string' && !/^\d+$/.test(first)) {
      local = true; // a pipe or Unix socket path
    } else {
      host = typeof args[1] === 'string' ? args[1] : undefined;
    }
    if (!local && !isLoopback(host)) {
      const error = refusal(host);
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return connect.apply(this, args);
  };

  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === 'function') {
    globalThis.fetch = function guardedFetch(input, init) {
      let host = '';
      try {
        const target = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url ?? input);
        host = new URL(target).hostname;
      } catch { host = ''; }
      if (host !== '' && !isLoopback(host)) return Promise.reject(new TypeError(refusal(host).message));
      return originalFetch.call(this, input, init);
    };
  }
}
