import assert from 'node:assert/strict';
import test from 'node:test';
import { makeReceipt, makeReceiptFromFacts } from './receipts/index.js';
import { buildReport, coverageLine, foldReportData, type ReportOptions } from './report.js';
import * as reportModule from './report.js';
import { openStore, type Store, type StoreRecord } from './store/index.js';
import { withTempFolder } from './test-helpers.js';

const options: ReportOptions = { by: 'day', tree: false };
type ReportData = { records: StoreRecord[]; rawEventAggregates: Array<{ vendor: string; sniffedVersion: string; eventKind: string; count: number; unparsedLines: number }> };
const record = (overrides: Partial<StoreRecord> = {}): StoreRecord => ({
  id: 'claude:a:b:0', vendor: 'claude', machineId: 'local', accountId: null, sessionId: 'shared-session',
  parentSessionId: null, projectKey: null, model: 'claude-opus-5-5', tier: 'standard', inputTokens: 1,
  outputTokens: 2, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
  at: '2026-11-14T12:00:00.000Z', localDay: '2026-11-14', readerVersion: 'claude-2', sourceFile: 'file', sourceOffset: 1,
  ...overrides,
});

test('tree keys include vendor so equal session ids stay separate', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.upsertRecord(record({ machineId: store.machineId }));
    store.upsertRecord(record({ id: 'codex:response:r', vendor: 'codex', machineId: store.machineId, readerVersion: 'codex-1' }));
    const report = buildReport(store, { by: 'day', tree: true });
    assert.deepEqual(report.rows.map((row) => row.key), ['claude:shared-session', 'codex:shared-session']);
    await store.close();
  });
});

test('vendor-aware unknown kind rule is shared by report inputs', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.insertRawEvent({ vendor: 'claude', sourceFile: 'a', sourceOffset: 1, sniffedVersion: 'x', readerVersion: 'claude-2', eventKind: 'assistant', becameRecord: false, envelope: '{}' });
    store.insertRawEvent({ vendor: 'codex', sourceFile: 'b', sourceOffset: 1, sniffedVersion: 'x', readerVersion: 'codex-1', eventKind: 'session_meta', becameRecord: false, envelope: '{}' });
    store.insertRawEvent({ vendor: 'codex', sourceFile: 'b', sourceOffset: 2, sniffedVersion: 'x', readerVersion: 'codex-1', eventKind: 'future_kind', becameRecord: false, envelope: '{}' });
    assert.equal(buildReport(store, options).coverage.unknownEventTypes, 1);
    await store.close();
  });
});

test('merged coverage names machine count and local-only unknown event scope', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.upsertRecord(record({ machineId: store.machineId }));
    store.upsertRecord(record({ id: 'claude:c:d:0', machineId: 'remote-machine' }));
    const report = buildReport(store, options);
    assert.deepEqual(report.coverage.machineIds, [store.machineId, 'remote-machine'].sort());
    assert.match(coverageLine(report.coverage), /across 2 machines/);
    assert.match(coverageLine(report.coverage), /unknown events are from this machine only/);
    await store.close();
  });
});

test('report receipt fields and digest use only filtered records and measured counts', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.upsertRecord(record({ machineId: store.machineId, accountId: 'local-account' }));
    store.upsertRecord(record({ id: 'claude:remote:x:0', machineId: 'remote-machine', accountId: 'remote-account', readerVersion: 'claude-1', outputTokens: 4 }));
    const filteredOptions: ReportOptions = { by: 'day', tree: false, machine: 'remote-machine' };
    const firstReport = buildReport(store, filteredOptions);
    const first = makeReceipt(store, firstReport, filteredOptions);
    const same = makeReceipt(store, buildReport(store, filteredOptions), filteredOptions);
    assert.equal(first.id, same.id);
    assert.deepEqual(first.machines, ['remote-machine']);
    assert.deepEqual(first.accounts, ['remote-account']);
    assert.deepEqual(first.tools, [{ vendor: 'claude', readerVersion: 'claude-1' }]);
    store.upsertRecord(record({ id: 'claude:remote:x:0', machineId: 'remote-machine', accountId: 'remote-account', readerVersion: 'claude-1', outputTokens: 9, sourceOffset: 2 }));
    const changed = makeReceipt(store, buildReport(store, filteredOptions), filteredOptions);
    assert.notEqual(changed.id, first.id);
    await store.close();
  });
});

test('receipt identity includes unknown event aggregates and remains deterministic', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.insertRecord(record({ machineId: store.machineId }));
    const first = makeReceipt(store, buildReport(store, options), options);
    store.insertRawEvent({ vendor: 'claude', sourceFile: 'synthetic', sourceOffset: 2, sniffedVersion: 'future',
      readerVersion: 'claude-2', eventKind: 'future_kind', becameRecord: false, envelope: '{}' });
    const report = buildReport(store, options);
    const second = makeReceipt(store, report, options);
    const repeated = makeReceipt(store, report, options);
    assert.notEqual(second.id, first.id);
    assert.deepEqual(second.unknownEvents, { future_kind: 1 });
    assert.equal(repeated.id, second.id);
    await store.close();
  });
});

test('bounded report fold preserves report bytes and receipt identity', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    store.upsertRecord(record({ machineId: store.machineId, accountId: 'account-a', projectKey: 'project-a' }));
    store.upsertRecord(record({ id: 'codex:response:r', vendor: 'codex', machineId: store.machineId,
      accountId: 'account-b', sessionId: 'child', parentSessionId: 'shared-session', projectKey: 'project-b',
      model: 'gpt-5', readerVersion: 'codex-1', at: '2026-11-15T12:00:00.000Z', localDay: '2026-11-15' }));
    const reportOptions: ReportOptions[] = [
      { by: 'day', tree: false, timeZone: 'UTC' },
      { by: 'week', tree: false, timeZone: 'UTC' },
      { by: 'month', tree: false, timeZone: 'UTC' },
      { by: 'model', tree: false, timeZone: 'UTC' },
      { by: 'session', tree: false, timeZone: 'UTC' },
      { by: 'project', tree: false, timeZone: 'UTC' },
      { by: 'day', tree: true, timeZone: 'UTC' },
    ];
    for (const selected of reportOptions) {
      const data = reportModule.readReportData(store, selected);
      const legacyDocument = buildReport(store, selected, data);
      const legacyReceipt = makeReceipt(store, legacyDocument, selected, data);
      const folded = foldReportData(store, selected);
      folded.document.generatedAt = legacyDocument.generatedAt;
      assert.equal(JSON.stringify(folded.document), JSON.stringify(legacyDocument));
      assert.deepEqual(makeReceiptFromFacts(folded.document, selected, folded.receiptFacts), legacyReceipt);
    }
    await store.close();
  });
});

test('one bounded report query and aggregate facts are shared with its receipt', () => {
  let boundedReads = 0;
  let fullRecordReads = 0;
  let fullRawReads = 0;
  const store = {
    machineId: 'local',
    queryRecords(query: unknown) { boundedReads += 1; assert.ok(query); return [record()]; },
    records() { fullRecordReads += 1; throw new Error('full records read'); },
    rawEvents() { fullRawReads += 1; throw new Error('full raw events read'); },
    rawEventAggregates() { return [{ vendor: 'claude', sniffedVersion: 'future', eventKind: 'future_kind', count: 2, unparsedLines: 0 }]; },
  } as unknown as Store;
  assert.equal(typeof (store as unknown as { queryRecords?: unknown }).queryRecords, 'function');
  const readReportData = (reportModule as unknown as { readReportData?: (store: Store, options: ReportOptions) => ReportData }).readReportData;
  assert.equal(typeof readReportData, 'function');
  if (!readReportData) return;
  const data = readReportData(store, { ...options, since: '2026-11-14', until: '2026-11-14' });
  const report = (buildReport as unknown as (store: Store, options: ReportOptions, data: ReportData) => ReturnType<typeof buildReport>)(store, options, data);
  const receipt = (makeReceipt as unknown as (store: Store, report: ReturnType<typeof buildReport>, options: ReportOptions, data: ReportData) => ReturnType<typeof makeReceipt>)(store, report, options, data);
  assert.equal(report.coverage.unknownEventTypes, 1);
  assert.deepEqual(receipt.unknownEvents, { future_kind: 2 });
  assert.equal(boundedReads, 1);
  assert.equal(fullRecordReads, 0);
  assert.equal(fullRawReads, 0);
});
