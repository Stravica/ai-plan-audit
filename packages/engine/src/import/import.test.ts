import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { exportDocument } from '../export/index.js';
import { openStore, recordColumns, storeDigest, type StoreRecord } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';
import { importFile, ImportFormatError, parseImport } from './index.js';

const record = (overrides: Partial<StoreRecord> = {}): StoreRecord => ({
  id: 'claude:message:request:0', vendor: 'claude', machineId: 'machine-a', accountId: null,
  sessionId: 'session-a', parentSessionId: null, projectKey: 'project-hash', model: 'claude-opus-5-5', tier: 'standard',
  inputTokens: 10, outputTokens: 20, cacheReadTokens: 3, cacheWrite5mTokens: 4, cacheWrite1hTokens: 5,
  reasoningTokens: 0, at: '2026-11-14T12:00:00.000Z', localDay: '2026-11-14', readerVersion: 'claude-2',
  sourceFile: 'source-hash', sourceOffset: 10, ...overrides,
});

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const csv = (records: StoreRecord[]): string => records.length === 0 ? '' : [recordColumns.join(','),
  ...records.map((item) => recordColumns.map((column) => csvCell(item[column])).join(','))].join('\r\n');

test('importing one export twice keeps every table digest and receipt id unchanged', async () => {
  await withTempFolder(async (folder) => {
    const file = path.join(folder, 'export.data');
    await writeFile(file, JSON.stringify(exportDocument([record()], 2, true, 'machine-a')));
    const storeFolder = path.join(folder, 'store');
    const first = await importFile(file, storeFolder);
    const openedAfterFirst = await openStore({ storeOverride: storeFolder, readonly: true });
    const firstDigest = storeDigest(openedAfterFirst);
    await openedAfterFirst.close();
    const second = await importFile(file, storeFolder);
    const openedAfterSecond = await openStore({ storeOverride: storeFolder, readonly: true });
    assert.equal(storeDigest(openedAfterSecond), firstDigest);
    await openedAfterSecond.close();
    assert.equal(first.receiptId, second.receiptId);
    assert.equal(second.machines[0]?.added, 0);
    assert.equal(second.machines[0]?.updated, 0);
    assert.equal(second.machines[0]?.unchanged, 1);
  });
});

test('round trip through a second machine changes nothing on the first store', async () => {
  await withTempFolder(async (folder) => {
    const firstFolder = path.join(folder, 'a');
    const firstStore = await openStore({ storeOverride: firstFolder });
    firstStore.upsertRecord(record({ machineId: firstStore.machineId }));
    const firstExport = path.join(folder, 'a.json');
    await writeFile(firstExport, JSON.stringify(exportDocument(firstStore.records(), firstStore.schemaVersion, true, firstStore.machineId)));
    await firstStore.close();
    await importFile(firstExport, firstFolder);
    const seeded = await openStore({ storeOverride: firstFolder, readonly: true });
    const before = storeDigest(seeded);
    await seeded.close();
    const secondFolder = path.join(folder, 'b');
    await importFile(firstExport, secondFolder);
    const secondStore = await openStore({ storeOverride: secondFolder, readonly: true });
    const secondExport = path.join(folder, 'b.json');
    await writeFile(secondExport, JSON.stringify(exportDocument(secondStore.records(), secondStore.schemaVersion, true, secondStore.machineId)));
    await secondStore.close();
    const result = await importFile(secondExport, firstFolder);
    const firstAgain = await openStore({ storeOverride: firstFolder, readonly: true });
    assert.equal(result.machines[0]?.added, 0);
    assert.equal(result.machines[0]?.updated, 0);
    assert.equal(storeDigest(firstAgain), before);
    await firstAgain.close();
  });
});

test('newer records replace older records and older records never replace newer records', async () => {
  await withTempFolder(async (folder) => {
    const storeFolder = path.join(folder, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    store.upsertRecord(record({ readerVersion: 'claude-1', outputTokens: 3 }));
    await store.close();
    const newerFile = path.join(folder, 'newer.ndjson');
    await writeFile(newerFile, JSON.stringify(record({ outputTokens: 30 })));
    assert.equal((await importFile(newerFile, storeFolder)).machines[0]?.updated, 1);
    const olderFile = path.join(folder, 'older.ndjson');
    await writeFile(olderFile, JSON.stringify(record({ readerVersion: 'claude-1', outputTokens: 1 })));
    assert.equal((await importFile(olderFile, storeFolder)).machines[0]?.keptAsNewer, 1);
    const final = await openStore({ storeOverride: storeFolder, readonly: true });
    assert.equal(final.records()[0]?.outputTokens, 30);
    await final.close();
  });
});

test('same id from another machine counts once and keeps the stored machine', async () => {
  await withTempFolder(async (folder) => {
    const storeFolder = path.join(folder, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    store.upsertRecord(record({ machineId: 'machine-a', readerVersion: 'claude-1' }));
    await store.close();
    const file = path.join(folder, 'other.ndjson');
    await writeFile(file, JSON.stringify(record({ machineId: 'machine-b', outputTokens: 99 })));
    const result = await importFile(file, storeFolder);
    assert.equal(result.machines[0]?.heldUnderAnotherMachine, 1);
    const final = await openStore({ storeOverride: storeFolder, readonly: true });
    assert.equal(final.records().length, 1);
    assert.equal(final.records()[0]?.machineId, 'machine-a');
    assert.equal(final.records()[0]?.outputTokens, 99);
    await final.close();
  });
});

test('truncated input is rejected before any table changes', async () => {
  await withTempFolder(async (folder) => {
    const storeFolder = path.join(folder, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    const before = storeDigest(store);
    await store.close();
    const file = path.join(folder, 'truncated.data');
    await writeFile(file, '{"schema":"aiplanaudit.export.v1","meta":');
    await assert.rejects(importFile(file, storeFolder), ImportFormatError);
    const after = await openStore({ storeOverride: storeFolder, readonly: true });
    assert.equal(storeDigest(after), before);
    await after.close();
  });
});

test('JSON NDJSON and CSV normalize to identical records and receipt ids', async () => {
  await withTempFolder(async (folder) => {
    const records = [record()];
    const inputs = [
      ['json', JSON.stringify(exportDocument(records, 2, true, 'machine-a'))],
      ['ndjson', records.map((item) => JSON.stringify(item)).join('\n')],
      ['csv', csv(records)],
    ] as const;
    const digests: string[] = [];
    const receipts: string[] = [];
    for (const [name, content] of inputs) {
      const file = path.join(folder, name);
      await writeFile(file, content);
      const storeFolder = path.join(folder, `store-${name}`);
      receipts.push((await importFile(file, storeFolder)).receiptId);
      const store = await openStore({ storeOverride: storeFolder, readonly: true });
      digests.push(JSON.stringify(store.records().map((item) => Object.fromEntries(Object.entries(item).map(([field, value]) => [field, value ?? null])))));
      assert.equal(store.rawEvents().length, 0);
      assert.equal(store.database.all('SELECT * FROM cursors').length, 0);
      await store.close();
    }
    assert.equal(new Set(digests).size, 1);
    assert.equal(new Set(receipts).size, 1);
  });
});

test('import canonicalizes new timestamps without rewriting stored offset timestamps', async () => {
  await withTempFolder(async (folder) => {
    const offsetRecord = record({ at: '2026-11-14T17:00:00.000+05:00' });
    const file = path.join(folder, 'offset.ndjson');
    await writeFile(file, JSON.stringify(offsetRecord));
    const newFolder = path.join(folder, 'new');
    await importFile(file, newFolder);
    const canonical = await openStore({ storeOverride: newFolder, readonly: true });
    assert.equal(canonical.records()[0]?.at, '2026-11-14T12:00:00.000Z');
    await canonical.close();

    const existingFolder = path.join(folder, 'existing');
    const existing = await openStore({ storeOverride: existingFolder });
    existing.insertRecord(offsetRecord);
    await existing.close();
    await importFile(file, existingFolder);
    const unchanged = await openStore({ storeOverride: existingFolder, readonly: true });
    assert.equal(unchanged.records()[0]?.at, offsetRecord.at);
    await unchanged.close();
  });
});

test('empty file and empty valid JSON export are accepted explicitly', async () => {
  await withTempFolder(async (folder) => {
    const empty = path.join(folder, 'empty');
    await writeFile(empty, '');
    assert.equal((await importFile(empty, path.join(folder, 'empty-store'))).rowsRead, 0);
    const json = path.join(folder, 'empty.json');
    await writeFile(json, JSON.stringify(exportDocument([], 2, true, 'machine-a')));
    const result = await importFile(json, path.join(folder, 'json-store'));
    assert.equal(result.rowsRead, 0);
    assert.deepEqual(result.machines, []);
  });
});

test('export metadata always uses the store machine for merged and empty stores', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const merged = exportDocument([record({ machineId: 'remote-machine' })], store.schemaVersion, true, store.machineId);
    const empty = exportDocument([], store.schemaVersion, true, store.machineId);
    assert.equal(merged.meta.machineId, store.machineId);
    assert.equal(empty.meta.machineId, store.machineId);
    await store.close();
  });
});

test('import validation rejects missing columns bad values and exports without all', () => {
  const missing = { ...record() } as Partial<StoreRecord>;
  delete missing.machineId;
  assert.throws(() => parseImport(JSON.stringify(missing)), ImportFormatError);
  assert.throws(() => parseImport(JSON.stringify({ ...record(), inputTokens: -1 })), ImportFormatError);
  assert.throws(() => parseImport(JSON.stringify(exportDocument([record()], 2, false, 'machine-a'))), ImportFormatError);
  assert.throws(() => parseImport(JSON.stringify({ schema: 'other', meta: {}, records: [] })), ImportFormatError);
  assert.throws(() => parseImport(JSON.stringify({ schema: 'aiplanaudit.export.v1', meta: { schemaVersion: 999, machineId: 'x' }, records: [] })), ImportFormatError);
});
