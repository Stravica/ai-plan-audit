import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { StoreRecord } from '../store/index.js';
import { priceRecord, priceSnapshot, type PriceRow } from './index.js';

// Read through the exported row type, so no test here depends on the shape of one snapshot file.
const shippedRows = priceSnapshot.rows as unknown as PriceRow[];
const shippedSources = priceSnapshot.sources as unknown as Array<{ sourceUrl: string; retrievedAt: string }>;
const promptSize = (row: PriceRow): string => row.condition?.promptTokensAtMost !== undefined ? `to ${row.condition.promptTokensAtMost}`
  : row.condition?.promptTokensOver !== undefined ? `over ${row.condition.promptTokensOver}` : 'any';
const rowName = (row: PriceRow): string => `${row.model} ${row.tier} ${promptSize(row)}`;

const newClaudeRows = ['claude-opus-5-6 standard any', 'claude-opus-5-6 fast any', 'claude-sonnet-5-6 standard any'];
const newCodexModels = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'];

const record = (vendor: StoreRecord['vendor'], cacheWrite5mTokens: number, model = 'claude-sonnet-4-5'): StoreRecord => ({
  id: `${vendor}:synthetic`, vendor, machineId: 'synthetic-machine', accountId: null, sessionId: null,
  parentSessionId: null, projectKey: null, model, tier: 'standard', inputTokens: 1_000,
  outputTokens: 100, cacheReadTokens: 0, cacheWrite5mTokens, cacheWrite1hTokens: 0, reasoningTokens: 0,
  at: '2026-11-17T12:00:00.000Z', localDay: '2026-11-17', readerVersion: `${vendor}-synthetic`,
  sourceFile: 'synthetic', sourceOffset: 1,
});

test('SC1: every shipped price row carries its vendor retrieval date', () => {
  // A page can be listed twice, once per day it was read: a row's page and date must be listed together.
  const reads = new Set(shippedSources.map((source) => `${source.sourceUrl} ${source.retrievedAt}`));
  assert.ok(shippedRows.length > 0);
  for (const row of shippedRows) assert.ok(reads.has(`${row.sourceUrl} ${row.retrievedAt}`), `${rowName(row)}: ${row.sourceUrl} ${row.retrievedAt}`);
});

test('SC1: every shipped price row carries the snapshot date, except the three no longer on the pricing pages', () => {
  const older = shippedRows.filter((row) => row.retrievedAt !== priceSnapshot.retrievedAt);
  assert.deepEqual(older.map((row) => `${row.model} ${row.tier} ${row.retrievedAt}`).sort(),
    ['claude-opus-4-8 fast 2026-11-13', 'gpt-5 fast 2026-11-14', 'gpt-5 standard 2026-11-14']);
});

test('SC1: the shipped snapshot has a priced row for each new model, tier and prompt size', () => {
  const wanted = [...newClaudeRows, ...newCodexModels.flatMap((model) => ['standard', 'fast'].flatMap((tier) =>
    ['to 272000', 'over 272000'].map((size) => `${model} ${tier} ${size}`)))];
  const problems: string[] = [];
  for (const name of wanted) {
    const rows = shippedRows.filter((row) => rowName(row) === name);
    const [row] = rows;
    if (!row || rows.length > 1) {
      problems.push(`${name}: ${rows.length} rows`);
      continue;
    }
    const { input, output, cacheRead } = row.unitPrices;
    if (!(Number(input) > 0) || !(Number(output) > 0)) problems.push(`${name}: input ${input}, output ${output}`);
    // A Claude fast row's cache prices may be empty, never zero.
    const mayBeEmpty = row.model.startsWith('claude-') && row.tier === 'fast' && cacheRead === null;
    if (!mayBeEmpty && !(Number(cacheRead) > 0)) problems.push(`${name}: cache read ${cacheRead}`);
  }
  assert.deepEqual(problems, []);
});

test('SC1: gpt-5.6-sol holds its published prices in micro-USD per million tokens', () => {
  const rows = shippedRows.filter((row) => row.model === 'gpt-5.6-sol')
    .map((row) => [rowName(row), row.unitPrices.input, row.unitPrices.output, row.unitPrices.cacheRead]);
  assert.deepEqual(rows.sort((left, right) => String(left[0]).localeCompare(String(right[0]))), [
    ['gpt-5.6-sol fast over 272000', 20_000_000, 90_000_000, 2_000_000],
    ['gpt-5.6-sol fast to 272000', 10_000_000, 60_000_000, 1_000_000],
    ['gpt-5.6-sol flex over 272000', 5_000_000, 22_500_000, 500_000],
    ['gpt-5.6-sol flex to 272000', 2_500_000, 15_000_000, 250_000],
    ['gpt-5.6-sol standard over 272000', 10_000_000, 45_000_000, 1_000_000],
    ['gpt-5.6-sol standard to 272000', 5_000_000, 30_000_000, 500_000],
  ]);
});

test('SC1: one standard record of each new model comes out priced', () => {
  const records = [...['claude-opus-5-6', 'claude-sonnet-5-6'].map((model) => record('claude', 0, model)),
    ...newCodexModels.map((model) => record('codex', 0, model))];
  const unpriced = records.filter((item) => {
    const price = priceRecord(item);
    return !price.priced || !(Number(price.microUnits) > 0);
  });
  assert.deepEqual(unpriced.map((item) => item.model), []);
});

test('SC1: one gpt-5.6-sol record comes out at the published price', () => {
  // 1,000 input and 100 output tokens at 5 and 30 USD per million.
  assert.deepEqual(priceRecord(record('codex', 0, 'gpt-5.6-sol')), {
    priced: true, microUnits: 8_000, missCostMicroUnits: 5_000,
  });
});

test('SC1: no row of the p-0002 snapshot is lost from the shipped one', async () => {
  const earlier = JSON.parse(await readFile(path.resolve('packages', 'engine', 'src', 'prices', 'snapshots', 'p-0002.json'), 'utf8')) as { rows: PriceRow[] };
  assert.ok(earlier.rows.length > 0);
  const shipped = new Set(shippedRows.map(rowName));
  assert.deepEqual(earlier.rows.map(rowName).filter((name) => !shipped.has(name)), []);
});

test('Cursor cache writes without a duration make the whole record unpriced', () => {
  assert.deepEqual(priceRecord(record('cursor', 100_000)), {
    priced: false, microUnits: null, missCostMicroUnits: null,
  });
  assert.deepEqual(priceRecord(record('cursor', 0)), {
    priced: true, microUnits: 4_500, missCostMicroUnits: 3_000,
  });
  assert.deepEqual(priceRecord(record('claude', 100_000)), {
    priced: true, microUnits: 379_500, missCostMicroUnits: 303_000,
  });
});
