import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openStore } from '../store/index.js';
import { spawnEnv } from '../../../cli/test/spawn-env.js';

test('synthetic memory fixture and child measurement use both readers and both drivers', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-memory-script-'));
  const storeFolder = path.join(root, 'store');
  const baseEnv = {
    ...process.env,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'profile'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'),
    CODEX_HOME: path.join(root, 'codex-config'),
    AIPLANAUDIT_HOME: path.join(root, 'audit-home'),
  };
  try {
    const built = spawnSync(process.execPath, ['scripts/build-memory-fixture.mjs', storeFolder, '40'], {
      encoding: 'utf8', env: baseEnv,
    });
    assert.equal(built.status, 0, built.stderr);
    const store = await openStore({ storeOverride: storeFolder, readonly: true });
    try {
      const records = store.records();
      assert.equal(records.length, 40);
      assert.deepEqual([...new Set(records.map((record) => record.vendor))].sort(), ['claude', 'codex']);
      assert.equal(new Set(records.map((record) => `${record.vendor}:${record.sessionId}`)).size, 2);
    } finally { await store.close(); }

    for (const forceWasm of [false, true]) {
      const output = path.join(root, forceWasm ? 'wasm.html' : 'native.html');
      const measured = spawnSync(process.execPath, [
        'scripts/measure-export-memory.mjs', storeFolder, output, '2026-11-15T00:00:00.000Z', path.resolve('.'),
      ], { encoding: 'utf8', env: spawnEnv({ ...baseEnv, ...(forceWasm ? { AIPLANAUDIT_FORCE_WASM: '1' } : {}) }) });
      assert.equal(measured.status, 0, measured.stderr);
      const result = JSON.parse(measured.stdout) as Record<string, unknown>;
      assert.equal(result.records, 40);
      assert.equal(result.sessions, 2);
      assert.equal(result.driver, forceWasm ? 'sql.js' : 'better-sqlite3');
      assert.equal(result.totalsEqual, true);
      assert.ok(Number(result.bytes) > 0);
      assert.ok(Number(result.peakMiB) > 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
