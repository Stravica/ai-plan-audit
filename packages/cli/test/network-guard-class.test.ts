// T7.1: the test runner loads a network guard into every test process; it refuses a connection to any non-loopback
// host through fetch, node:http, node:https, node:net and node:tls. Each try below is made only once the guard is
// known to be loaded, and goes to a documentation address (192.0.2.1, RFC 5737) that routes nowhere.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import test from 'node:test';
import tls from 'node:tls';

const guardMarker = Symbol.for('aiplanaudit.test.processNetworkGuard');
const outside = '192.0.2.1';
const refused = /network guard: refused/;

function guardLoaded(): boolean {
  return (globalThis as Record<symbol, unknown>)[guardMarker] === true;
}

function connectionError(open: () => { once(event: 'error', listener: (error: Error) => void): unknown; destroy(): void }): Promise<Error> {
  return new Promise((resolve) => {
    const handle = open();
    handle.once('error', (error: Error) => { handle.destroy(); resolve(error); });
  });
}

test('T7.1: this test process runs with the network guard loaded', () => {
  assert.equal(guardLoaded(), true, 'the test runner did not load the network guard into this test process');
});

test('T7.1: fetch, node:http, node:https, node:net and node:tls are each refused a non-loopback host', async () => {
  assert.equal(guardLoaded(), true, 'the network guard is not loaded, so no connection is tried');
  await assert.rejects(fetch(`http://${outside}:9/`), refused);
  assert.match((await connectionError(() => http.get({ host: outside, port: 9, path: '/' }))).message, refused);
  assert.match((await connectionError(() => https.get({ host: outside, port: 9, path: '/' }))).message, refused);
  assert.match((await connectionError(() => net.connect({ host: outside, port: 9 }))).message, refused);
  assert.match((await connectionError(() => tls.connect({ host: outside, port: 9, servername: 'aiplanaudit.app' }))).message, refused);
  assert.match((await connectionError(() => net.connect(9, 'aiplanaudit.app'))).message, refused);
});

test('T7.1: a loopback connection still opens under the guard', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(); });
      socket.once('error', reject);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('T7.1: a child process a test spawns loads the guard too', () => {
  assert.equal(guardLoaded(), true, 'the network guard is not loaded in this test process');
  const child = spawnSync(process.execPath, ['-e', `process.stdout.write(String(globalThis[Symbol.for('aiplanaudit.test.processNetworkGuard')] === true))`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'true');
});
