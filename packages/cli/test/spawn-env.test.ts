import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { TELEMETRY_OVERRIDE_VARIABLE, sinkRequests, spawnEnv } from './spawn-env.js';

// The child stops before any request when the guard is not loaded, so a broken guard can never reach the network.
const FETCH_CHILD = `
if (globalThis.fetch.name !== 'guardedFetch') { process.stdout.write('unguarded'); process.exit(9); }
fetch('https://aiplanaudit.app/api/v1/aggregate', { method: 'POST', body: '{}' })
  .then(() => { process.stdout.write('sent'); process.exit(0); },
    (error) => { process.stdout.write(String(error && error.message)); process.exit(7); });
`;

test('TG1: a child under the spawn environment is refused a fetch to the aggregate endpoint and the sink sees nothing', async () => {
  const before = await sinkRequests();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', FETCH_CHILD], { encoding: 'utf8', env: spawnEnv() });
  assert.equal(child.status, 7, `${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /refused/);
  assert.match(child.stdout, /aiplanaudit\.app/);
  assert.equal(await sinkRequests(), before);
});

test('TG1: the spawn environment names a loopback telemetry override', () => {
  const value = spawnEnv({ [TELEMETRY_OVERRIDE_VARIABLE]: 'https://aiplanaudit.app' })[TELEMETRY_OVERRIDE_VARIABLE];
  assert.ok(value);
  const parsed = new URL(value);
  assert.equal(parsed.protocol, 'http:');
  assert.ok(['127.0.0.1', '[::1]'].includes(parsed.hostname), parsed.hostname);
  assert.equal(new URL(spawnEnv({})[TELEMETRY_OVERRIDE_VARIABLE] ?? '').protocol, 'http:');
});

test('TG1: the guard is added to a caller NODE_OPTIONS and the caller preload still runs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-spawn-env-'));
  try {
    const preload = path.join(root, 'own.mjs');
    await writeFile(preload, "process.stdout.write('own-preload ');\n");
    const env = spawnEnv({ ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', FETCH_CHILD], { encoding: 'utf8', env });
    assert.equal(child.status, 7, `${child.stdout}${child.stderr}`);
    assert.match(child.stdout, /^own-preload .*refused/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
