import assert from 'node:assert/strict';
import test from 'node:test';
import type { StoreRecord } from '../store/index.js';
import { priceRecord, priceSnapshot } from './index.js';

const record = (vendor: StoreRecord['vendor'], cacheWrite5mTokens: number): StoreRecord => ({
  id: `${vendor}:synthetic`, vendor, machineId: 'synthetic-machine', accountId: null, sessionId: null,
  parentSessionId: null, projectKey: null, model: 'claude-sonnet-4-5', tier: 'standard', inputTokens: 1_000,
  outputTokens: 100, cacheReadTokens: 0, cacheWrite5mTokens, cacheWrite1hTokens: 0, reasoningTokens: 0,
  at: '2026-11-17T12:00:00.000Z', localDay: '2026-11-17', readerVersion: `${vendor}-synthetic`,
  sourceFile: 'synthetic', sourceOffset: 1,
});

test('every shipped price row carries its vendor retrieval date', () => {
  const datesBySource = new Map(priceSnapshot.sources.map((source) => [source.sourceUrl, source.retrievedAt]));
  assert.ok(priceSnapshot.rows.length > 0);
  for (const row of priceSnapshot.rows) {
    assert.equal((row as { retrievedAt?: string }).retrievedAt, datesBySource.get(row.sourceUrl), `${row.model} ${row.tier}`);
  }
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
