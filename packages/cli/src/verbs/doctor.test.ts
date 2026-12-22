import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { captureCountersPath, installRecordPath, type StatuslineInstallRecord } from '../../../engine/src/statusline/index.js';
import { withSettingsEnvironment } from '../../../engine/src/test-helpers.js';
import { openStore } from '../../../engine/src/store/index.js';
import { doctorResult } from './doctor.js';
import { spawnEnv } from '../../test/spawn-env.js';

const cliBin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

function runDoctor(store: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync(process.execPath, [cliBin, 'doctor', '--store', store, '--json', ...args], {
    encoding: 'utf8', env: spawnEnv(env),
  });
}

test('doctor passes the package version to the feed check', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const store = path.join(root, 'store');
    const codex = path.join(root, 'codex');
    await Promise.all([mkdir(store), mkdir(codex)]);
    const originalEnvironment = process.env;
    let checkedVersion: string | undefined;
    const manifest = JSON.parse(await readFile(path.resolve('packages', 'cli', 'package.json'), 'utf8')) as { version: string };
    process.env = { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
      AIPLANAUDIT_HOME: store };
    try {
      await doctorResult(store, new Date('2026-11-16T00:00:00.000Z'), async (options) => {
        checkedVersion = options.currentVersion;
        return { status: 'disabled', feed: null, detail: 'synthetic feed result', exitCode: 0 };
      }, async () => manifest.version);
    } finally {
      process.env = originalEnvironment;
    }
    assert.equal(checkedVersion, manifest.version);
  });
});

test('doctor reports an interrupted remove and honours the warning threshold', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const store = path.join(root, 'store');
    const codex = path.join(root, 'codex');
    await Promise.all([mkdir(store), mkdir(codex)]);
    const record: StatuslineInstallRecord = {
      schema: 'aiplanaudit.statusline-install.v1', state: 'pending', operation: 'remove', settingsPathHash: 'synthetic',
      fileExisted: true, previousStatusLine: null, installedStatusLine: 'synthetic', afterHash: 'synthetic',
      previousCommand: null, hookCommand: 'aiplanaudit statusline',
    };
    await writeFile(installRecordPath(store), JSON.stringify(record));
    const guarded = { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
      AIPLANAUDIT_HOME: store };
    const result = runDoctor(store, guarded, '--fail-on', 'warn');
    assert.equal(result.status, 2);
    const output = JSON.parse(result.stdout) as {
      statusline: { state: string; operation: string };
      findings: Array<{ kind: string; detail: string }>;
    };
    assert.equal(output.statusline.state, 'pending');
    assert.equal(output.statusline.operation, 'remove');
    assert.ok(output.findings.some((finding) => finding.kind === 'pendingStatusline' && finding.detail.includes('remove')));
  });
});

test('doctor treats malformed capture counters as a warning instead of crashing', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const store = path.join(root, 'store');
    const codex = path.join(root, 'codex');
    await Promise.all([mkdir(store), mkdir(codex)]);
    await writeFile(captureCountersPath(store), 'null');
    const guarded = { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
      AIPLANAUDIT_HOME: store };
    const result = runDoctor(store, guarded);
    assert.equal(result.status, 0);
    const output = JSON.parse(result.stdout) as {
      statusline: { captureFailures: Record<string, number> };
      findings: Array<{ kind: string }>;
    };
    assert.deepEqual(output.statusline.captureFailures, {});
    assert.ok(output.findings.some((finding) => finding.kind === 'invalidCaptureCounters'));
  });
});

test('doctor reports a non-integer schema version as an error finding', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const store = path.join(root, 'store');
    const codex = path.join(root, 'codex');
    await mkdir(codex);
    const opened = await openStore({ storeOverride: store });
    opened.database.run("UPDATE meta SET value = 'abc' WHERE key = 'schemaVersion'");
    await opened.close();
    const guarded = { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
      AIPLANAUDIT_HOME: store };
    const result = runDoctor(store, guarded);
    assert.equal(result.status, 0);
    const output = JSON.parse(result.stdout) as { findings: Array<{ kind: string; severity: string; detail: string }> };
    assert.ok(output.findings.some((finding) => finding.kind === 'storeIntegrity' && finding.severity === 'error'
      && finding.detail.includes('schemaVersion')));
  });
});
