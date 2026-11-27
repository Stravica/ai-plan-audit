import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { openStore, type StoreRecord } from '../../engine/src/store/index.js';
import { TELEMETRY_SEND_ENABLED, telemetryFields, type TelemetryPayload } from '../../engine/src/telemetry/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

function run(args: string[], root: string, environment: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_DATA_HOME: path.join(root, 'data'),
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      CODEX_HOME: path.join(root, 'codex'),
      AIPLANAUDIT_HOME: path.join(root, 'audit'),
      ...environment,
    },
  });
}

test('Cursor records appear in the exact telemetry payload while sending stays off', async () => {
  await withTempFolder(async (root) => {
    const storeOverride = path.join(root, 'store');
    const store = await openStore({ storeOverride });
    const record: StoreRecord = {
      id: 'synthetic-cursor-record',
      vendor: 'cursor',
      machineId: store.machineId,
      accountId: null,
      sessionId: 'synthetic-cursor-session',
      parentSessionId: null,
      projectKey: null,
      model: 'synthetic-model-a',
      tier: 'standard',
      inputTokens: 4_000,
      outputTokens: 700,
      cacheReadTokens: 200,
      cacheWrite5mTokens: 100,
      cacheWrite1hTokens: 0,
      reasoningTokens: 0,
      at: '2026-11-10T09:15:00.000Z',
      localDay: '2026-11-10',
      readerVersion: 'cursor-1',
      sourceFile: 'synthetic-cursor.log',
      sourceOffset: 12,
    };
    store.insertRecord(record);
    store.insertRecord({
      ...record,
      id: 'synthetic-cursor-record-other-model',
      sessionId: 'synthetic-cursor-session-other-model',
      model: 'provider/synthetic-model-b',
      inputTokens: 100_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      sourceOffset: 13,
    });
    await store.close();

    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(204);
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address() as AddressInfo;
      const environment = { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: `http://127.0.0.1:${address.port}` };
      const status = run(['telemetry', 'status', '--json', '--store', storeOverride], root, environment);
      assert.equal(status.status, 0, status.stderr);
      assert.equal(TELEMETRY_SEND_ENABLED, false);
      assert.equal(requests, 0, `telemetry made ${requests} requests`);

      const shown = run(['telemetry', 'show', '--json', '--store', storeOverride], root, environment);
      assert.equal(shown.status, 0, shown.stderr);
      const payload = JSON.parse(shown.stdout) as TelemetryPayload;
      assert.deepEqual(Object.keys(payload).sort(), telemetryFields.map((field) => field.key).sort());
      assert.deepEqual(payload.vendorsPresent, ['cursor']);
      assert.deepEqual(payload.models, [
        { vendor: 'cursor', model: 'other', tokenBucket: '100k-1m', apiUsdBucket: null },
        { vendor: 'cursor', model: 'synthetic-model-a', tokenBucket: '<10k', apiUsdBucket: null },
      ]);
      assert.equal(requests, 0, `telemetry made ${requests} requests`);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

test('quota and reconcile reject Cursor with exit 2', async () => {
  await withTempFolder(async (root) => {
    const storeOverride = path.join(root, 'store');
    const quota = run(['quota', '--vendor', 'cursor', '--no-scan', '--json', '--store', storeOverride], root);
    assert.equal(quota.status, 2, quota.stderr);
    assert.match(quota.stderr, /cursor: quota is not available/);

    const reconcile = run([
      'reconcile', '--vendor', 'cursor', '--ccusage', path.join(root, 'synthetic-daily.json'),
      '--no-scan', '--json', '--store', storeOverride,
    ], root);
    assert.equal(reconcile.status, 2, reconcile.stderr);
    assert.match(reconcile.stderr, /cursor: reconcile is not available/);
  });
});
