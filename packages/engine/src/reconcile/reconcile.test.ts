import assert from 'node:assert/strict';
import test from 'node:test';
import { priceRecord } from '../prices/index.js';
import { openStore, type Store, type StoreRecord } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';
import { buildReconcile, parseCcusage, type ParsedCcusage } from './index.js';
import { readCcusage } from './index.js';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const CCUSAGE_MAX_BYTES = 10 * 1024 * 1024;

const day = '2026-11-14';
const record = (store: Store, overrides: Partial<StoreRecord>): StoreRecord => ({
  id: String(overrides.id), vendor: 'claude', machineId: store.machineId, accountId: null,
  sessionId: String(overrides.id), parentSessionId: null, projectKey: null, model: 'claude-opus-5-5', tier: 'standard',
  inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
  reasoningTokens: 0, at: `${day}T12:00:00.000Z`, localDay: day, readerVersion: 'claude-2',
  sourceFile: 'synthetic', sourceOffset: 1, ...overrides,
});
const amount = (tokens: number, microUnits: number) => ({ tokens: { input: tokens, output: 0, cacheCreation: 0,
  cacheRead: 0, reasoning: 0, total: tokens }, cost: { currency: 'USD' as const, microUnits } });

test('a model filter rebuilds the ccusage day row from the selected model', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const own = record(store, { id: 'model-a', model: 'claude-opus-5-5', inputTokens: 2 });
    store.insertRecord(own);
    const cost = priceRecord(own).microUnits ?? 0;
    const parsed: ParsedCcusage = { vendor: 'claude', sourceHash: 'synthetic', rows: [
      { day, model: null, amount: amount(5, cost + 100) }, { day, model: 'claude-opus-5-5', amount: amount(2, cost) },
      { day, model: 'other-model', amount: amount(3, 100) },
    ] };
    const result = buildReconcile(store, parsed, { model: 'claude-opus-5-5' }, []);
    const dayRow = result.rows.find((row) => row.scope === 'day');
    assert.equal(dayRow?.difference.totalTokens, 0);
    assert.equal(dayRow?.difference.costMicroUnits, 0);
    await store.close();
  });
});

test('priced records remain comparable when another record is unpriced', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const priced = record(store, { id: 'priced', inputTokens: 2 });
    const unpriced = record(store, { id: 'unpriced', model: 'invented-model', inputTokens: 3, sourceOffset: 2 });
    store.insertRecord(priced); store.insertRecord(unpriced);
    const cost = priceRecord(priced).microUnits ?? 0;
    const parsed: ParsedCcusage = { vendor: 'claude', sourceHash: 'synthetic', rows: [
      { day, model: null, amount: amount(2, cost) }, { day, model: 'claude-opus-5-5', amount: amount(2, cost) },
    ] };
    const result = buildReconcile(store, parsed, {}, []);
    const unpricedRow = result.rows.find((row) => row.model === 'invented-model') as typeof result.rows[number] & {
      categories: Record<string, { tokenDifference: number; evidenceCount: number }>;
    };
    const dayRow = result.rows.find((row) => row.scope === 'day');
    assert.equal(dayRow?.difference.costMicroUnits, 0);
    assert.equal(unpricedRow.categories.unpriced?.tokenDifference, 3);
    assert.equal(unpricedRow.categories.unpriced?.evidenceCount, 1);
    await store.close();
  });
});

test('one micro-USD with equal tokens is rounding rather than a price-table difference', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const own = record(store, { id: 'rounding', inputTokens: 2 });
    store.insertRecord(own);
    const cost = priceRecord(own).microUnits ?? 0;
    const parsed: ParsedCcusage = { vendor: 'claude', sourceHash: 'synthetic', rows: [
      { day, model: null, amount: amount(2, cost - 1) }, { day, model: own.model, amount: amount(2, cost - 1) },
    ] };
    const row = buildReconcile(store, parsed, {}, []).rows.find((item) => item.model === own.model) as
      typeof buildReconcile extends (...args: never[]) => infer R ? R extends { rows: Array<infer T> } ? T & {
        categories: Record<string, { costMicroUnitsDifference: number | null }>;
      } : never : never;
    assert.equal(row.categories.rounding?.costMicroUnitsDifference, 1);
    assert.equal(row.categories.priceTable.costMicroUnitsDifference, 0);
    await store.close();
  });
});

test('ccusage rejects totals that disagree with daily rows and duplicate day-model rows', () => {
  const totals = { inputTokens: 1, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 1, totalCost: 0.1 };
  assert.throws(() => parseCcusage(JSON.stringify({ daily: [], totals })), /daily rows do not sum to totals/);
  const daily = [0, 1].map(() => ({ date: day, inputTokens: 1, outputTokens: 0, cacheCreationTokens: 0,
    cacheReadTokens: 0, totalTokens: 1, totalCost: 0.1, modelBreakdowns: [] }));
  assert.throws(() => parseCcusage(JSON.stringify({ daily, totals: { ...totals, inputTokens: 2, totalTokens: 2, totalCost: 0.2 } })),
    /repeats day and model/);
});

test('ccusage refuses an oversized file before reading its JSON', async () => {
  await withTempFolder(async (folder) => {
    const file = path.join(folder, 'oversized.json');
    await writeFile(file, 'x');
    await import('node:fs/promises').then(({ truncate }) => truncate(file, CCUSAGE_MAX_BYTES + 1));
    await assert.rejects(readCcusage(file), /exceeds/);
  });
});
