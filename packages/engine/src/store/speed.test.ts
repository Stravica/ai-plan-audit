import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { exportDocument } from '../export/index.js';
import { importFile } from '../import/index.js';
import { scanClaude } from '../readers/claude/read.js';
import { buildReport, readReportData, type ReportOptions } from '../report.js';
import { makeReceipt, storeReceipt } from '../receipts/index.js';
import { withSettingsEnvironment } from '../test-helpers.js';
import { openStore, type OpenStoreOptions, type Store } from './index.js';

type InstrumentedStoreOptions = OpenStoreOptions & { onPersist: () => void };
type TransactionalStore = Store & { transaction<T>(work: () => Promise<T>): Promise<T> };

function syntheticLine(index: number): string {
  // Synthetic input mirrors the Claude Code 2.1.319 assistant event shape.
  return JSON.stringify({
    type: 'assistant',
    message: {
      id: `message-${index}`,
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      content: [],
      usage: { input_tokens: 1, output_tokens: 1, service_tier: 'standard' },
    },
    requestId: `request-${index}`,
    cwd: '/synthetic/project',
    sessionId: 'synthetic-session',
    uuid: `assistant-${index}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    version: '2.1.319',
  });
}

test('WASM scan transaction persists once and rollback leaves the prior store intact', async () => {
  await withSettingsEnvironment(async ({ root, home, config }) => {
    const claudeHome = path.join(root, 'claude');
    const projects = path.join(claudeHome, 'projects', 'synthetic');
    const codexHome = path.join(root, 'codex');
    await Promise.all([mkdir(projects, { recursive: true }), mkdir(codexHome)]);
    await writeFile(path.join(projects, 'records.jsonl'), `${syntheticLine(0)}\n${syntheticLine(1)}\n`);
    const storeFolder = path.join(root, 'store');
    const seeded = await openStore({ storeOverride: storeFolder, forceWasm: true });
    await seeded.close();
    let writes = 0;
    const options = { storeOverride: storeFolder, forceWasm: true, onPersist: () => { writes += 1; } } as InstrumentedStoreOptions;
    const store = await openStore(options) as TransactionalStore;
    assert.equal(typeof store.transaction, 'function');
    await store.transaction(() => scanClaude(store, {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: claudeHome,
      CODEX_HOME: codexHome,
      AIPLANAUDIT_HOME: storeFolder,
    }));
    assert.equal(writes, 1);
    await store.close();
    assert.equal(writes, 1);

    writes = 0;
    const rolledBack = await openStore(options) as TransactionalStore;
    await assert.rejects(rolledBack.transaction(async () => {
      rolledBack.database.run("INSERT INTO meta(key, value) VALUES ('speedRollback', 'changed')");
      throw new Error('synthetic interruption');
    }), /synthetic interruption/);
    assert.equal(writes, 0);
    await rolledBack.close();
    assert.equal(writes, 0);
    const reopened = await openStore({ storeOverride: storeFolder, readonly: true, forceWasm: true });
    assert.equal(reopened.database.get("SELECT value FROM meta WHERE key = 'speedRollback'"), undefined);
    await reopened.close();
    assert.equal(config.startsWith(root), true);
  });
});

test('WASM persistence replaces atomically and keeps the old database on a pre-rename failure', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const storeFolder = path.join(root, 'wasm-atomic');
    const seeded = await openStore({ storeOverride: storeFolder, forceWasm: true });
    seeded.database.run("INSERT INTO meta(key, value) VALUES ('atomicSeed', 'before')");
    await seeded.close();
    const file = path.join(storeFolder, 'store.db');
    const before = await readFile(file);
    const beforeInode = (await stat(file)).ino;
    const openWithHook = openStore as unknown as (options: OpenStoreOptions & {
      beforeWasmRename?: () => void;
    }) => Promise<Store>;
    const failed = await openWithHook({ storeOverride: storeFolder, forceWasm: true,
      beforeWasmRename: () => { throw new Error('synthetic pre-rename failure'); } });
    assert.throws(() => failed.database.run("UPDATE meta SET value = 'failed' WHERE key = 'atomicSeed'"), /pre-rename/);
    await failed.close().catch(() => undefined);
    assert.deepEqual(await readFile(file), before);
    const reopened = await openStore({ storeOverride: storeFolder, readonly: true, forceWasm: true });
    assert.equal(reopened.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'atomicSeed'")?.value, 'before');
    await reopened.close();
    const normal = await openStore({ storeOverride: storeFolder, forceWasm: true });
    normal.database.run("UPDATE meta SET value = 'after' WHERE key = 'atomicSeed'");
    await normal.close();
    assert.notEqual((await stat(file)).ino, beforeInode);
    assert.deepEqual((await readdir(storeFolder)).filter((name) => name.includes('.tmp')), []);
  });
});

test('synthetic scan speed probes commit once at 1000, 3000 and 10000 records on both drivers', async () => {
  await withSettingsEnvironment(async ({ root, home }) => {
    const codexHome = path.join(root, 'codex');
    await mkdir(codexHome);
    for (const records of [1_000, 3_000, 10_000]) {
      const claudeHome = path.join(root, `claude-${records}`);
      const projects = path.join(claudeHome, 'projects', 'synthetic');
      await mkdir(projects, { recursive: true });
      await writeFile(path.join(projects, 'records.jsonl'), `${Array.from({ length: records }, (_, index) => syntheticLine(index)).join('\n')}\n`);
      for (const [driver, forceWasm] of [['native', false], ['wasm', true]] as const) {
        const storeFolder = path.join(root, `store-${driver}-${records}`);
        const seeded = await openStore({ storeOverride: storeFolder, forceWasm });
        await seeded.close();
        let writes = 0;
        const store = await openStore({ storeOverride: storeFolder, forceWasm, onPersist: () => { writes += 1; } } as InstrumentedStoreOptions) as TransactionalStore;
        assert.equal(typeof store.transaction, 'function');
        const started = performance.now();
        await store.transaction(() => scanClaude(store, {
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: claudeHome,
          CODEX_HOME: codexHome,
          AIPLANAUDIT_HOME: storeFolder,
        }));
        const seconds = (performance.now() - started) / 1_000;
        await store.close();
        process.stdout.write(`speed probe: ${driver} ${records} records ${seconds.toFixed(3)} seconds ${writes} writes\n`);
        assert.equal(writes, 1);
      }
    }
  });
});

test('WASM import and standalone receipt writes each persist once', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const sourceFolder = path.join(root, 'source');
    const source = await openStore({ storeOverride: sourceFolder, forceWasm: true });
    source.upsertRecord({
      id: 'claude:message:request:0', vendor: 'claude', machineId: source.machineId, accountId: null,
      sessionId: 'session', parentSessionId: null, projectKey: null, model: 'claude-opus-5-5', tier: 'standard',
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
      reasoningTokens: 0, at: '2026-01-01T00:00:00.000Z', localDay: '2026-01-01', readerVersion: 'claude-2',
      sourceFile: 'synthetic-source', sourceOffset: 1,
    });
    const exportFile = path.join(root, 'export.json');
    await writeFile(exportFile, JSON.stringify(exportDocument(source.records(), source.schemaVersion, true, source.machineId)));
    await source.close();

    const importFolder = path.join(root, 'import');
    const importSeed = await openStore({ storeOverride: importFolder, forceWasm: true });
    await importSeed.close();
    let importWrites = 0;
    await importFile(exportFile, importFolder, { forceWasm: true, onPersist: () => { importWrites += 1; } });
    assert.equal(importWrites, 1);

    const reportStore = await openStore({ storeOverride: importFolder, readonly: true, forceWasm: true });
    const reportOptions: ReportOptions = { by: 'day', tree: false };
    const data = readReportData(reportStore, reportOptions);
    const report = buildReport(reportStore, reportOptions, data);
    const receipt = makeReceipt(reportStore, report, reportOptions, data);
    await reportStore.close();
    let receiptWrites = 0;
    await storeReceipt(importFolder, receipt, { forceWasm: true, onPersist: () => { receiptWrites += 1; } });
    assert.equal(receiptWrites, 1);
  });
});
