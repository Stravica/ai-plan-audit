import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { exportDocument } from '../export/index.js';
import { makeReceipt } from '../receipts/index.js';
import { buildReport } from '../report.js';
import { openStore, recordContent, storeDigest, type StoreRecord } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';
import { importFile } from './index.js';

const cursorRecord = (machineId: string): StoreRecord => ({
  id: 'cursor:synthetic-log-path:synthetic-line-digest',
  vendor: 'cursor',
  machineId,
  accountId: null,
  sessionId: 'synthetic-session-a',
  parentSessionId: null,
  projectKey: null,
  model: 'synthetic-model-a',
  tier: 'standard',
  inputTokens: 101,
  outputTokens: 23,
  cacheReadTokens: 17,
  cacheWrite5mTokens: 5,
  cacheWrite1hTokens: 0,
  reasoningTokens: 0,
  at: '2026-11-10T09:15:00.000Z',
  localDay: '2026-11-10',
  readerVersion: 'cursor-1',
  sourceFile: 'synthetic-source-digest',
  sourceOffset: 41,
});

test('Cursor records survive export all and repeated import while billed usage stays local', async () => {
  await withTempFolder(async (folder) => {
    const sourceFolder = path.join(folder, 'source-store');
    const source = await openStore({ storeOverride: sourceFolder });
    source.upsertRecord(cursorRecord(source.machineId));
    source.database.run(`INSERT INTO cursorBilledUsage
      (eventDigest, at, kind, model, maxModeBoolean, maxModeRaw, cacheWriteTokens, inputTokens, cacheReadTokens,
        outputTokens, totalTokens, billedAmount, free)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      'synthetic-billed-event-digest', '2026-11-10T09:16:00.000Z', 'Synthetic Kind', 'synthetic-model-a',
      0, null, 5, 101, 17, 23, 146, '1.25', 0,
    ]);
    const exported = exportDocument(source.records(), source.schemaVersion, true, source.machineId);
    const expected = source.records().map(recordContent);
    assert.equal(exported.records.filter((record) => record.vendor === 'cursor').length, 1);
    const exportFile = path.join(folder, 'cursor-export.json');
    await writeFile(exportFile, JSON.stringify(exported));
    await source.close();

    const targetFolder = path.join(folder, 'target-store');
    const first = await importFile(exportFile, targetFolder);
    const afterFirst = await openStore({ storeOverride: targetFolder, readonly: true });
    assert.deepEqual(afterFirst.records().filter((record) => record.vendor === 'cursor').map(recordContent), expected);
    assert.equal(afterFirst.cursorBilledUsage().length, 0);
    const firstDigest = storeDigest(afterFirst);
    await afterFirst.close();

    const second = await importFile(exportFile, targetFolder);
    const afterSecond = await openStore({ storeOverride: targetFolder, readonly: true });
    assert.equal(storeDigest(afterSecond), firstDigest);
    assert.equal(second.machines[0]?.unchanged, 1);
    assert.equal(second.machines[0]?.added, 0);
    assert.equal(first.receiptId, second.receiptId);
    await afterSecond.close();
  });
});

test('report receipt states the Cursor record and billed-usage dedupe rules', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.upsertRecord(cursorRecord(store.machineId));
    const options = { by: 'day' as const, tree: false };
    const receipt = makeReceipt(store, buildReport(store, options), options);
    assert.equal(receipt.dedupeRules.cursor,
      'Log entries use hashes of the path relative to logs/ and of the line. Usage file rows use a hash of all columns except User.');
    await store.close();
  });
});

test('report receipt without Cursor data keeps its prior dedupe-rule shape', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.upsertRecord({
      ...cursorRecord(store.machineId),
      id: 'claude:synthetic-message:synthetic-request:0',
      vendor: 'claude',
      model: 'synthetic-model-b',
      readerVersion: 'claude-2',
    });
    const options = { by: 'day' as const, tree: false };
    const receipt = makeReceipt(store, buildReport(store, options), options);
    assert.equal('cursor' in receipt.dedupeRules, false);
    await store.close();
  });
});
