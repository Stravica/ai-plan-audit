// Store schema 7 (0.2.0, B1: QF7). The schema 6 store is made from the released statements, held as data in
// fixtures/schema-6.sql, never by turning a new store back: a store turned back keeps the new tables under an old number.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { importFile } from '../import/index.js';
import { makeQuotaObservation } from '../quota/index.js';
import { withTempFolder } from '../test-helpers.js';
import { openDatabase, type Database, type SqlValue } from './database.js';
import { openStore, type QuotaObservation, type StoreRecord } from './index.js';

const statements = path.resolve('packages', 'engine', 'src', 'store', 'fixtures', 'schema-6.sql');
type Row = Record<string, SqlValue>;

const record = (id: string, vendor: 'claude' | 'codex' | 'cursor', changes: Row = {}): Row => ({
  id: `${vendor}:${id}`, vendor, machineId: 'machine-old', accountId: null, sessionId: `session-${id}`, parentSessionId: null, projectKey: null, model: 'made-up-model',
  tier: 'standard', inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWrite5mTokens: 4, cacheWrite1hTokens: 5, reasoningTokens: 6,
  at: '2026-11-04T12:00:00.000Z', localDay: '2026-11-04', readerVersion: `${vendor}-2`, sourceFile: `file-${id}`, sourceOffset: 7, ...changes });
const reading = (id: string, vendor: string, source: string, changes: Row = {}): Row => ({
  quotaObservationId: `q-${id}`, vendor, machineId: 'machine-old', accountId: null, windowLabel: '7d', windowMinutes: 10_080, usedPercent: 12.5,
  resetsAt: '2026-11-08T00:00:00.000Z', observedAt: '2026-11-04T12:00:00.000Z', scope: 'all-models', source, ...changes });

// Rows of every kind a 0.1.0 store can hold.
const oldRows: Record<string, Row[]> = {
  meta: [{ key: 'schemaVersion', value: '6' }, { key: 'machineId', value: 'machine-old' }, { key: 'firstRun', value: '2026-01-01T00:00:00.000Z' }, { key: 'installId', value: 'install-old' }],
  records: [record('one', 'claude'), record('two', 'codex', { accountId: 'account', parentSessionId: 'session-one', tier: 'fast' }), record('three', 'cursor', { sessionId: null, model: null })],
  rawEvents: [{ vendor: 'claude', sourceFile: 'file-one', sourceOffset: 7, sniffedVersion: '2.1.319', readerVersion: 'claude-2', eventKind: 'assistant', becameRecord: 1, envelope: '{"a":1}' }],
  cursors: [{ sourceFile: 'file-one', size: 10, mtime: 1.5, byteOffset: 10, readerVersion: 'claude-2' }],
  receipts: [{ id: 'r-old', inputsHash: 'hash', body: '{"schema":"aiplanaudit.receipt.v1"}', createdAt: '2026-11-04T12:00:00.000Z' }],
  quotaObservations: [reading('statusline', 'claude', 'statusline'), reading('rollout', 'codex', 'rollout', { accountId: 'account', scope: 'gpt-a' }),
    reading('endpoint', 'claude', 'endpoint', { resetsAt: null }), reading('spend', 'claude', 'statusline', { windowLabel: 'spend', windowMinutes: null })],
  corrections: [{ id: 'c-old', sourceHash: 'hash', vendor: 'claude', localDay: '2026-11-04', model: 'made-up-model', category: 'unknown', tokenDelta: -1, costMicroUnitsDelta: 2,
    reason: 'made up', author: 'user', createdAt: '2026-11-04T12:00:00.000Z' }],
  cursorBilledUsage: [{ eventDigest: 'digest', at: '2026-11-04T12:00:00.000Z', kind: 'Included', model: 'made-up-model', maxModeBoolean: 1, maxModeRaw: null, cacheWriteTokens: 1,
    inputTokens: 2, cacheReadTokens: null, outputTokens: 4, totalTokens: 7, billedAmount: '0.10', free: 0 }],
};

async function makeOldStore(folder: string, forceWasm: boolean, extra = ''): Promise<string> {
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, 'store.db');
  // The native driver first, as 0.1.0 leaves a store; the fallback reads the same file once it is closed.
  const database = await openDatabase({ file, readonly: false, forceWasm });
  try {
    database.exec(await readFile(statements, 'utf8'));
    for (const [table, rows] of Object.entries(oldRows)) for (const row of rows) {
      const names = Object.keys(row);
      database.run(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, Object.values(row));
    }
    if (extra) database.exec(extra);
  } finally { await database.close(); }
  return file;
}

// Each old row as it stands now, by its old columns alone: a new column may stand beside them.
function heldRows(database: Database): Record<string, string[]> {
  return Object.fromEntries(Object.entries(oldRows).map(([table, rows]) => {
    const names = Object.keys(rows[0] ?? {});
    return [table, database.all<Row>(`SELECT ${names.join(', ')} FROM ${table}`).filter((row) => row.key !== 'schemaVersion').map((row) => JSON.stringify(names.map((name) => row[name]))).sort()];
  }));
}
const expectedRows = Object.fromEntries(Object.entries(oldRows).map(([table, rows]) => [table,
  rows.filter((row) => row.key !== 'schemaVersion').map((row) => JSON.stringify(Object.values(row))).sort()]));

const storedNumber = (database: Database): number => Number(database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schemaVersion'")?.value);
const tableNames = (database: Database): string[] => database.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => row.name);

for (const forceWasm of [false, true]) {
  const driver = forceWasm ? 'the fallback driver' : 'the native driver';

  test(`QF7: a schema 6 store opens as schema 7 with every row equal, on ${driver}`, async () => {
    await withTempFolder(async (root) => {
      for (const readonly of [false, true]) {
        const folder = path.join(root, readonly ? 'read' : 'write');
        const file = await makeOldStore(folder, forceWasm);
        const store = await openStore({ storeOverride: folder, forceWasm, readonly });
        try {
          assert.equal(store.schemaVersion, 7);
          assert.equal(store.machineId, 'machine-old');
          assert.deepEqual(heldRows(store.database), expectedRows);
          for (const row of store.quotaObservations()) assert.equal((row as unknown as { severity: unknown }).severity, null, 'an old reading got a severity');
        } finally { await store.close(); }
        const raw = await openDatabase({ file, readonly: true, forceWasm });
        try {
          // The rule of the released 0.1.0: it refuses a store whose number is above its own 6.
          assert.equal(storedNumber(raw), 7);
          assert.ok(storedNumber(raw) > 6, '0.1.0 would open the upgraded store');
        } finally { await raw.close(); }
      }
    });
  });

  test(`QF7: the upgraded table keeps the new source and its severity, and still refuses a source it does not know, on ${driver}`, async () => {
    await withTempFolder(async (root) => {
      await makeOldStore(root, forceWasm);
      const store = await openStore({ storeOverride: root, forceWasm });
      try {
        const make = (source: string, severity: string | null): QuotaObservation => makeQuotaObservation({ vendor: 'claude', machineId: 'machine-old', accountId: null, windowLabel: '7d',
          windowMinutes: 10_080, usedPercent: 12, resetsAt: null, observedAt: '2026-11-05T12:00:00.000Z', scope: 'Fable', source, severity } as unknown as Omit<QuotaObservation, 'quotaObservationId'>);
        assert.equal(store.insertQuotaObservation(make('claudeUsage', 'warning')), true, 'the table does not take the source claudeUsage');
        const held = store.quotaObservations().find((row) => row.scope === 'Fable') as unknown as Row;
        assert.deepEqual([held.source, held.severity], ['claudeUsage', 'warning']);
        assert.equal(store.insertQuotaObservation(make('a source of its own', null)), false);
      } finally { await store.close(); }
    });
  });

  test(`QF7: an upgrade that stops halfway leaves the schema 6 store as it was, on ${driver}`, async () => {
    await withTempFolder(async (root) => {
      // The write of the new number fails, whichever statement makes it, so the work before it must be undone.
      const stop = "WHEN NEW.key = 'schemaVersion' AND NEW.value = '7' BEGIN SELECT RAISE(ABORT, 'stopped halfway'); END;";
      const file = await makeOldStore(root, forceWasm, `CREATE TRIGGER stopInsert BEFORE INSERT ON meta ${stop} CREATE TRIGGER stopUpdate BEFORE UPDATE ON meta ${stop}`);
      const look = async (): Promise<{ number: number; tables: string[]; rows: Record<string, string[]> }> => {
        const database = await openDatabase({ file, readonly: true, forceWasm });
        try { return { number: storedNumber(database), tables: tableNames(database), rows: heldRows(database) }; } finally { await database.close(); }
      };
      const before = await look();
      assert.equal(before.number, 6);
      await assert.rejects(async () => { await (await openStore({ storeOverride: root, forceWasm })).close(); }, /stopped halfway/, 'the upgrade did not write the number 7');
      assert.deepEqual(await look(), before);
      const database = await openDatabase({ file, readonly: false, forceWasm });
      try { database.exec('DROP TRIGGER stopInsert; DROP TRIGGER stopUpdate;'); } finally { await database.close(); }
      const store = await openStore({ storeOverride: root, forceWasm });
      try {
        assert.equal(store.schemaVersion, 7);
        assert.deepEqual(heldRows(store.database), expectedRows);
      } finally { await store.close(); }
    });
  });
}

test('QF7: a file exported by 0.1.0 is imported whole, as JSON, NDJSON and CSV', async () => {
  await withTempFolder(async (root) => {
    const records = (oldRows.records ?? []).map((row) => ({ ...row }));
    const columns = Object.keys(records[0] ?? {});
    assert.equal(columns.length, 20);
    const files: Array<[string, string]> = [
      ['json', JSON.stringify({ schema: 'aiplanaudit.export.v1', meta: { schemaVersion: 6, machineId: 'machine-old' }, records })],
      ['ndjson', records.map((row) => JSON.stringify(row)).join('\n')],
      ['csv', [columns.join(','), ...records.map((row) => columns.map((column) => row[column] ?? '').join(','))].join('\r\n')],
    ];
    for (const [format, text] of files) {
      const file = path.join(root, `export.${format}`);
      await writeFile(file, text);
      const folder = path.join(root, format);
      await importFile(file, folder);
      const store = await openStore({ storeOverride: folder, readonly: true });
      try {
        const held = (store.records() as unknown as Array<StoreRecord & Row>).map((row) => JSON.stringify(columns.map((column) => row[column]))).sort();
        assert.deepEqual(held, expectedRows.records, format);
      } finally { await store.close(); }
    }
  });
});
