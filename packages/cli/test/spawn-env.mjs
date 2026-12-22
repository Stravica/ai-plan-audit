// The one spawn environment for every test and test script that runs the CLI.
// It always points telemetry at a loopback sink this module starts, and adds the network guard
// to any NODE_OPTIONS the caller passes, so a caller's own preload still runs.
// The daily update check is switched off (AIPLANAUDIT_UPDATE_CHECK=off) unless the caller points the feed at its own
// loopback server or sets that variable itself (an empty value included), so a feed request never lands on the sink.
// Paths resolve from the repository root, where every runner starts.
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { URL, pathToFileURL } from 'node:url';

export const TELEMETRY_OVERRIDE_VARIABLE = 'AIPLANAUDIT_TEST_TELEMETRY_BASE_URL';
export const FEED_OVERRIDE_VARIABLE = 'AIPLANAUDIT_TEST_FEED_BASE_URL';
export const UPDATE_CHECK_VARIABLE = 'AIPLANAUDIT_UPDATE_CHECK';
export const NETWORK_GUARD_PATH = path.resolve('packages', 'cli', 'test', 'network-guard.mjs');
export const NETWORK_GUARD_IMPORT = `--import ${pathToFileURL(NETWORK_GUARD_PATH).href}`;

let requests = 0;
const server = createServer((request, response) => {
  requests += 1;
  request.resume();
  request.on('end', () => response.writeHead(204).end());
});
server.on('connection', (socket) => socket.unref());
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
server.unref();
const address = server.address();

export const TELEMETRY_SINK_URL = `http://127.0.0.1:${address.port}`;

const isLoopbackOverride = (value) => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
  } catch { return false; }
};

export function spawnEnv(env = process.env) {
  const nodeOptions = [env.NODE_OPTIONS, NETWORK_GUARD_IMPORT].filter((value) => value).join(' ');
  const override = isLoopbackOverride(env[TELEMETRY_OVERRIDE_VARIABLE]) ? env[TELEMETRY_OVERRIDE_VARIABLE] : TELEMETRY_SINK_URL;
  const feedOff = !isLoopbackOverride(env[FEED_OVERRIDE_VARIABLE]) && env[UPDATE_CHECK_VARIABLE] === undefined;
  return { ...env, [TELEMETRY_OVERRIDE_VARIABLE]: override, NODE_OPTIONS: nodeOptions, ...(feedOff ? { [UPDATE_CHECK_VARIABLE]: 'off' } : {}) };
}

// Requests the sink has seen. A child run with spawnSync blocks this process, so let the loop settle first.
export async function sinkRequests() {
  await delay(100);
  return requests;
}
