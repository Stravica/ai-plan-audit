import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { acquireStoreLock, openStore } from '../store/index.js';
import { withSettingsEnvironment } from '../test-helpers.js';
import { availableNativeDriver } from '../store/database.js';
import { captureStatuslineBytes, countCaptureFailure, HOOK_BUDGET_MS, installRecordPath, readCaptureFailures, type StatuslineInstallRecord } from './index.js';
import { spawnEnv } from '../../../cli/test/spawn-env.js';

const cliBin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

test('capture skip kinds are counted outside the database', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'store');
    await captureStatuslineBytes(Buffer.from('{broken'), storeFolder);
    await captureStatuslineBytes(Buffer.from('{}'), storeFolder);
    const store = await openStore({ storeOverride: storeFolder });
    await store.close();
    const release = await acquireStoreLock(storeFolder);
    try { await captureStatuslineBytes(Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":1}}}'), storeFolder); }
    finally { await release(); }
    const unreadable = path.join(root, 'unreadable-store');
    await mkdir(unreadable);
    await writeFile(path.join(unreadable, 'store.db'), 'not a sqlite database');
    await captureStatuslineBytes(Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":1}}}'), unreadable);
    assert.deepEqual(await readCaptureFailures(storeFolder), { badJson: 1, missingRateLimits: 1, storeLocked: 1 });
    assert.equal((await readCaptureFailures(unreadable)).storeUnreadable, 1);
  });
});

test('forced WASM capture skips a large store inside the hook budget and counts native unavailability', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'large-store');
    await mkdir(storeFolder);
    await writeFile(path.join(storeFolder, 'store.db'), 'scratch');
    await truncate(path.join(storeFolder, 'store.db'), 64 * 1024 * 1024);
    const previous = process.env.AIPLANAUDIT_FORCE_WASM;
    process.env.AIPLANAUDIT_FORCE_WASM = '1';
    const started = performance.now();
    try {
      await captureStatuslineBytes(Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":1}}}'), storeFolder);
    } finally {
      if (previous === undefined) delete process.env.AIPLANAUDIT_FORCE_WASM;
      else process.env.AIPLANAUDIT_FORCE_WASM = previous;
    }
    assert.ok(performance.now() - started < 1_000);
    assert.equal((await readCaptureFailures(storeFolder)).nativeDriverUnavailable, 1);
  });
});

test('capture skips before store open when the native driver is unavailable', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'native-unavailable');
    const capture = captureStatuslineBytes as unknown as (bytes: Buffer, storeOverride: string, capturedAt: Date, dependencies: {
      availableDriver: () => Promise<{ driver: 'sql.js'; reason: string; wal: false }>;
    }) => Promise<number>;
    await capture(Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":1}}}'), storeFolder, new Date('2026-11-15T00:00:00.000Z'), {
      availableDriver: async () => ({ driver: 'sql.js', reason: 'synthetic native load failure', wal: false }),
    });
    const files = await readdir(storeFolder);
    assert.equal(files.some((file) => file === 'store.db' || file === 'store.db-wal' || file === 'store.db-shm'), false);
    assert.equal((await readCaptureFailures(storeFolder)).nativeDriverUnavailable, 1);
  });
});

test('native availability opens an in-memory database and treats constructor failure as unavailable', async () => {
  let constructedWith: string | undefined;
  const probe = availableNativeDriver as unknown as (dependencies: { loadNative: () => Promise<{
    default: new (file: string) => { close(): void };
  }> }) => Promise<{ driver: string }>;
  const result = await probe({ loadNative: async () => ({ default: class {
    constructor(file: string) { constructedWith = file; throw new Error('synthetic binary load failure'); }
    close(): void { /* unreachable */ }
  } }) });
  assert.equal(constructedWith, ':memory:');
  assert.equal(result.driver, 'sql.js');
});

// Far past the deadline, so a slow runner cannot reach it; a capture that waits for the probe fails here instead of hanging.
const PROBE_WAIT_LIMIT_MS = HOOK_BUDGET_MS * 25;

test('native driver probe that reaches the deadline keeps the budgetExceeded kind', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'native-probe-deadline');
    // The probe stays pending until the test releases it, so capture can return first only by leaving at the deadline.
    let probeStarted = false;
    let releaseProbe = (): void => undefined;
    const probeReleased = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const capture = captureStatuslineBytes(Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":1}}}'), storeFolder,
      new Date('2026-11-15T00:00:00.000Z'), {
        availableDriver: async () => {
          probeStarted = true;
          await probeReleased;
          return { driver: 'better-sqlite3', reason: 'synthetic delayed load', wal: true };
        },
      });
    let limit: NodeJS.Timeout | undefined;
    const first = await Promise.race([
      capture.then(() => 'capture returned' as const),
      new Promise<'probe still awaited'>((resolve) => { limit = setTimeout(() => resolve('probe still awaited'), PROBE_WAIT_LIMIT_MS); }),
    ]);
    clearTimeout(limit);
    releaseProbe();
    await capture;
    assert.equal(probeStarted, true);
    assert.equal(first, 'capture returned', 'capture waited for the pending driver probe past the deadline');
    assert.equal((await readCaptureFailures(storeFolder)).budgetExceeded, 1);
  });
});

test('slow first store open keeps the observation after budget work is spent', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'slow-first-store');
    let now = 0;
    await captureStatuslineBytes(Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":1}}}'), storeFolder,
      new Date('2026-11-15T00:00:00.000Z'), {
        availableDriver: async () => ({ driver: 'better-sqlite3', reason: 'synthetic native driver', wal: true }),
        now: () => now,
        openStore: async (options) => {
          const store = await openStore(options);
          now = HOOK_BUDGET_MS;
          return store;
        },
      });
    const store = await openStore({ storeOverride: storeFolder, readonly: true });
    assert.equal(store.quotaObservations().length, 1);
    await store.close();
    assert.deepEqual(await readCaptureFailures(storeFolder), {});
  });
});

test('forced WASM hook preserves chained output and code inside the budget', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const storeFolder = path.join(root, 'hook-large-store');
    await mkdir(storeFolder);
    await writeFile(path.join(storeFolder, 'store.db'), 'scratch');
    await truncate(path.join(storeFolder, 'store.db'), 64 * 1024 * 1024);
    const child = path.join(root, 'chain.mjs');
    await writeFile(child, "process.stdout.write('CHAIN');process.exit(7);\n");
    const record: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: 'test', fileExisted: true,
      previousStatusLine: '{}', installedStatusLine: '{}', afterHash: 'test', previousCommand: `"${process.execPath}" "${child}"`,
      hookCommand: 'aiplanaudit statusline' };
    await writeFile(installRecordPath(storeFolder), JSON.stringify(record));
    const started = performance.now();
    const result = spawnSync(process.execPath, [cliBin, 'statusline', '--store', storeFolder], { encoding: 'utf8',
      input: '{"rate_limits":{"five_hour":{"used_percentage":1}}}', env: spawnEnv({ ...env, HOME: home, USERPROFILE: home,
        CLAUDE_CONFIG_DIR: config, CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: storeFolder, AIPLANAUDIT_FORCE_WASM: '1' }) });
    assert.equal(result.status, 7);
    assert.equal(result.stdout, 'CHAIN');
    assert.ok(performance.now() - started < 1_000);
    assert.equal((await readCaptureFailures(storeFolder)).nativeDriverUnavailable, 1);
  });
});

test('concurrent capture failure counters lose no increments', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'counter-store');
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const hooks = { afterRead: async () => { arrivals += 1; if (arrivals === 2) release(); await barrier; } };
    await Promise.all([
      countCaptureFailure(storeFolder, 'badJson', hooks),
      countCaptureFailure(storeFolder, 'badJson', hooks),
    ]);
    assert.equal((await readCaptureFailures(storeFolder)).badJson, 2);
  });
});

test('(h) more failed ticks than the cap keep the event files within the cap and the counts exact', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'store');
    const kinds = ['missingInstallRecord', 'badJson', 'storeLocked'] as const;
    const expected: Record<string, number> = {};
    await mkdir(storeFolder, { recursive: true });
    await writeFile(path.join(storeFolder, 'unrelated.event'), 'keep');
    await writeFile(path.join(storeFolder, 'statusline-capture-failures.json.note'), 'keep');
    for (let tick = 0; tick < 137; tick += 1) {
      const kind = kinds[tick % kinds.length] as typeof kinds[number];
      await countCaptureFailure(storeFolder, kind);
      expected[kind] = (expected[kind] ?? 0) + 1;
      const events = (await readdir(storeFolder)).filter((name) => /^statusline-capture-failures\.json\..+\.event$/.test(name));
      assert.ok(events.length <= 50, `tick ${tick + 1}: ${events.length} event files`);
    }
    assert.deepEqual(await readCaptureFailures(storeFolder), expected);
    const names = await readdir(storeFolder);
    assert.ok(names.includes('unrelated.event') && names.includes('statusline-capture-failures.json.note'), 'other files are untouched');
  });
});

test('a fold stopped part way still reports exact counts, and the next fold finishes it', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'store');
    await mkdir(storeFolder, { recursive: true });
    const counters = path.join(storeFolder, 'statusline-capture-failures.json');
    await writeFile(counters, JSON.stringify({ badJson: 2 }));
    const folded = ['statusline-capture-failures.json.1-a.event', 'statusline-capture-failures.json.2-b.event'];
    await writeFile(path.join(storeFolder, folded[1] as string), JSON.stringify({ kind: 'badJson' }));
    await writeFile(path.join(storeFolder, 'statusline-capture-failures.json.3-c.event'), JSON.stringify({ kind: 'storeLocked' }));
    await writeFile(`${counters}.fold`, JSON.stringify({ counts: { badJson: 4 }, events: folded }));
    assert.deepEqual(await readCaptureFailures(storeFolder), { badJson: 4, storeLocked: 1 });
    for (let tick = 0; tick < 50; tick += 1) await countCaptureFailure(storeFolder, 'missingInstallRecord');
    assert.deepEqual(await readCaptureFailures(storeFolder), { badJson: 4, storeLocked: 1, missingInstallRecord: 50 });
    const names = await readdir(storeFolder);
    assert.equal(names.includes('statusline-capture-failures.json.fold'), false);
    assert.ok(names.filter((name) => name.endsWith('.event')).length <= 50);
  });
});
