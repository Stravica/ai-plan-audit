// Code hygiene of which source a week of `rate` uses; bound to no criterion.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDrift } from '../drift/index.js';
import { makeQuotaObservation } from '../quota/index.js';
import { openStore, type QuotaObservation } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';
import { buildRate, chooseSources } from './index.js';

type Rise = Parameters<typeof chooseSources>[0] extends Iterable<infer Item> ? Item : never;
const series = { vendor: 'claude', machineId: 'machine', accountId: null, windowLabel: '7d', windowMinutes: 10_080, scope: 'all-models' } as unknown as Rise['series'];
const rise = (source: Rise['source'], percentDelta: number, week = '2026-W45', of = series): Rise => ({ series: of, week, source, percentDelta });
const chosen = (...rises: Rise[]): string[] => [...chooseSources(rises).values()];

test('hygiene: the source with the larger rise is chosen, whichever comes first', () => {
  assert.deepEqual(chosen(rise('statusline', 3), rise('claudeUsage', 5)), ['claudeUsage']);
  assert.deepEqual(chosen(rise('claudeUsage', 5), rise('statusline', 3)), ['claudeUsage']);
  assert.deepEqual(chosen(rise('claudeUsage', 3), rise('statusline', 5)), ['statusline']);
});

test('hygiene: a tie goes to the status line, also when two sums of the same tenths differ in their last bits', () => {
  const summed = 0.1 + 0.2;
  assert.notEqual(summed, 0.3);
  assert.deepEqual(chosen(rise('statusline', 0.3), rise('claudeUsage', summed)), ['statusline']);
  assert.deepEqual(chosen(rise('claudeUsage', summed), rise('statusline', 0.3)), ['statusline']);
  assert.deepEqual(chosen(rise('claudeUsage', 0), rise('statusline', 0)), ['statusline']);
});

test('hygiene: each week of each series is chosen for itself', () => {
  const other = { ...series, windowLabel: 'other' };
  assert.deepEqual(chosen(rise('statusline', 1), rise('claudeUsage', 2), rise('statusline', 2, '2026-W46'), rise('claudeUsage', 1, '2026-W46'),
    rise('claudeUsage', 1, '2026-W45', other)), ['claudeUsage', 'statusline', 'claudeUsage']);
});

test('hygiene: a fetched limit of one surface is in neither rate nor drift, and is used once it covers all models', async () => {
  for (const [scope, used] of [['all-models / desktop', 0], ['all-models', 1]] as const) {
    await withTempFolder(async (folder) => {
      const store = await openStore({ storeOverride: folder });
      try {
        for (const [usedPercent, observedAt] of [[10, '2026-11-03T10:00:00.000Z'], [20, '2026-11-03T14:00:00.000Z']] as const) {
          const reading: Omit<QuotaObservation, 'quotaObservationId'> = { vendor: 'claude', machineId: store.machineId, accountId: null, windowLabel: '7d', windowMinutes: 10_080,
            usedPercent, resetsAt: '2026-12-01T00:00:00.000Z', observedAt, scope, source: 'claudeUsage', severity: 'normal' };
          assert.equal(store.insertQuotaObservation(makeQuotaObservation(reading)), true);
        }
        const now = new Date('2026-11-06T12:00:00.000Z');
        const rate = buildRate(store, {}, now);
        assert.equal(rate.pairs?.length ?? 0, used, scope);
        assert.equal(rate.weeks.length > 0, used === 1, scope);
        assert.equal(JSON.stringify(buildDrift(store, {}, now)).includes('desktop'), false, scope);
      } finally { await store.close(); }
    });
  }
});
