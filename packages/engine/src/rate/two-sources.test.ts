// One limit read by two sources, in quota, rate and drift (0.2.0, B1: QF10). `buildRate` has two code paths, one that keeps
// its pairs and one that does not (the HTML report's), and every rule here is shown on both.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDrift } from '../drift/index.js';
import { makeQuotaObservation } from '../quota/index.js';
import { buildQuota } from '../quota/report.js';
import { openStore, type QuotaObservation, type Store } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';
import { buildRate, type RateDocument, type WeeklyRate } from './index.js';

const now = new Date('2026-11-06T12:00:00.000Z');

interface Reading { source?: string; label?: string; minutes?: number | null; scope?: string; severity?: string | null; percent: number; at: string; reset?: string | null }

function add(store: Store, reading: Reading): void {
  const source = reading.source ?? 'statusline';
  // The store's own type does not name the new source or the severity yet.
  const row = makeQuotaObservation({ vendor: 'claude', machineId: store.machineId, accountId: null, windowLabel: reading.label ?? '7d',
    windowMinutes: reading.minutes === undefined ? 10_080 : reading.minutes, usedPercent: reading.percent, resetsAt: reading.reset === undefined ? '2026-12-01T00:00:00.000Z' : reading.reset,
    observedAt: reading.at, scope: reading.scope ?? 'all-models', source, severity: reading.severity ?? null } as unknown as Omit<QuotaObservation, 'quotaObservationId'>);
  // A table that does not know the source drops the row and says nothing.
  assert.equal(store.insertQuotaObservation(row), true, `the store did not keep a reading of source ${source}`);
}

let offset = 0;
function addTokens(store: Store, at: string, inputTokens: number, model = 'claude-sonnet-4-5'): void {
  offset += 1;
  assert.equal(store.insertRecord({ id: `claude:${offset}`, vendor: 'claude', machineId: store.machineId, accountId: null, sessionId: `session-${offset}`, parentSessionId: null,
    projectKey: null, model, tier: 'standard', inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
    at, localDay: at.slice(0, 10), readerVersion: 'claude-2', sourceFile: 'made-up', sourceOffset: offset }), true);
}

const withStore = (work: (store: Store) => void): Promise<void> => withTempFolder(async (folder) => {
  const store = await openStore({ storeOverride: folder });
  try { work(store); } finally { await store.close(); }
});

// The document that keeps its pairs, after showing that the other path gives the same weeks and summaries.
function rateOnBothPaths(store: Store): RateDocument {
  const kept = buildRate(store, { timeZone: 'UTC' }, now);
  const compact = buildRate(store, { timeZone: 'UTC' }, now, false);
  assert.deepEqual(compact.pairs, []);
  assert.deepEqual(compact.weeks, kept.weeks, 'the two code paths of rate differ');
  assert.deepEqual(compact.summaries, kept.summaries);
  return kept;
}
const weekOf = (document: RateDocument, week: string): WeeklyRate[] => document.weeks.filter((row) => row.week === week && row.model === null);
const noReset = (row: WeeklyRate | undefined): number => (row as unknown as { noResetPairs?: number } | undefined)?.noResetPairs ?? 0;

test('QF10: quota shows one row for a week read by two sources, whichever read it last', async () => {
  await withStore((store) => {
    add(store, { percent: 40, at: '2026-11-04T10:00:00.000Z' });
    add(store, { source: 'claudeUsage', severity: 'normal', percent: 41, at: '2026-11-04T11:00:00.000Z' });
    const held = (): unknown[] => buildQuota(store, { vendor: 'claude' }, now).rows.map((row) => row.kind === 'observation' ? [row.usedPercent, row.source] : row);
    assert.deepEqual(held(), [[41, 'claudeUsage']]);
    add(store, { percent: 42, at: '2026-11-04T12:00:00.000Z' });
    assert.deepEqual(held(), [[42, 'statusline']]);
  });
});

test('QF10: two limits that differ in their label alone do not hide each other in quota', async () => {
  await withStore((store) => {
    add(store, { source: 'endpoint', label: 'daily_all', minutes: null, scope: 'not stated', percent: 97, at: '2026-11-04T10:00:00.000Z' });
    add(store, { source: 'endpoint', label: 'monthly_all', minutes: null, scope: 'not stated', percent: 12, at: '2026-11-04T11:00:00.000Z' });
    const rows = buildQuota(store, { vendor: 'claude' }, now).rows;
    assert.deepEqual(rows.map((row) => [row.windowLabel, row.kind === 'observation' ? row.usedPercent : null]), [['daily_all', 97], ['monthly_all', 12]]);
  });
});

test('QF10: rate does not pair two limits that differ in their label alone', async () => {
  await withStore((store) => {
    add(store, { label: 'first', percent: 10, at: '2026-11-04T10:00:00.000Z' });
    add(store, { label: 'second', percent: 30, at: '2026-11-04T11:00:00.000Z' });
    add(store, { label: 'first', percent: 15, at: '2026-11-04T12:00:00.000Z' });
    add(store, { label: 'second', percent: 32, at: '2026-11-04T13:00:00.000Z' });
    const rate = rateOnBothPaths(store);
    assert.deepEqual(rate.pairs.map((pair) => [pair.series.windowLabel, pair.percentDelta]).sort(), [['first', 5], ['second', 2]]);
    assert.deepEqual(weekOf(rate, '2026-W45').map((row) => [row.series.windowLabel, row.percentDelta]).sort(), [['first', 5], ['second', 2]]);
  });
});

test('QF10: a pair with a missing reset is not usable', async () => {
  const reset = '2026-11-08T00:00:00.000Z';
  for (const [first, second] of [[null, null], [null, reset], [reset, null]]) {
    await withStore((store) => {
      add(store, { percent: 10, at: '2026-11-04T10:00:00.000Z', reset: first ?? null });
      add(store, { percent: 20, at: '2026-11-04T12:00:00.000Z', reset: second ?? null });
      addTokens(store, '2026-11-04T11:00:00.000Z', 100);
      const rate = rateOnBothPaths(store);
      const label = `${first} then ${second}`;
      assert.deepEqual(rate.pairs.map((pair) => [pair.usable, pair.reason as string, pair.tokens.total]), [[false, 'noReset', 0]], label);
      const [week, ...more] = weekOf(rate, '2026-W45');
      assert.equal(more.length, 0);
      assert.deepEqual([week?.usablePairs, week?.resetPairs, week?.noRisePairs, noReset(week), week?.percentDelta], [0, 0, 0, 1, 0], label);
    });
  }
});

test('QF10: two resets less than a minute apart are one reset, and a minute apart are two', async () => {
  for (const [second, reason] of [['2026-11-08T00:00:00.111Z', 'usable'], ['2026-11-08T00:00:59.999Z', 'usable'], ['2026-11-07T23:59:00.001Z', 'usable'],
    ['2026-11-08T00:01:00.000Z', 'reset'], ['2026-11-07T23:59:00.000Z', 'reset']] as const) {
    await withStore((store) => {
      add(store, { percent: 10, at: '2026-11-04T10:00:00.000Z', reset: '2026-11-08T00:00:00.000Z' });
      add(store, { percent: 20, at: '2026-11-04T12:00:00.000Z', reset: second });
      const rate = rateOnBothPaths(store);
      assert.deepEqual(rate.pairs.map((pair) => pair.reason), [reason], second);
      assert.equal(weekOf(rate, '2026-W45')[0]?.usablePairs, reason === 'usable' ? 1 : 0, second);
    });
  }
});

// Three weeks, each with status line readings round 11:00 and fetched ones round 15:00, so the tokens tell which were used.
function addThreeWeeks(store: Store): void {
  const weeks: Array<[string, string, number, number]> = [
    // day, reset, rise of the status line, rise of the fetched readings
    ['2026-10-21', '2026-10-24T00:00:00.000Z', 10, 30], ['2026-10-28', '2026-10-31T00:00:00.000Z', 20, 5], ['2026-11-04', '2026-11-07T00:00:00.000Z', 10, 10],
  ];
  for (const [day, reset, line, fetched] of weeks) {
    add(store, { percent: 10, at: `${day}T10:00:00.000Z`, reset });
    add(store, { percent: 10 + line, at: `${day}T12:00:00.000Z`, reset });
    addTokens(store, `${day}T11:00:00.000Z`, 200);
    add(store, { source: 'claudeUsage', severity: 'normal', percent: 10, at: `${day}T14:00:00.000Z`, reset });
    add(store, { source: 'claudeUsage', severity: 'normal', percent: 10 + fetched, at: `${day}T16:00:00.000Z`, reset });
    addTokens(store, `${day}T15:00:00.000Z`, 300);
  }
}

test('QF10: rate pairs within a source and takes for each week the source with the larger rise, the status line on a tie', async () => {
  await withStore((store) => {
    addThreeWeeks(store);
    const rate = rateOnBothPaths(store);
    const used = (week: string): unknown[] => weekOf(rate, week).map((row) => [row.percentDelta, row.usablePairs, row.tokens.total]);
    assert.deepEqual(used('2026-W43'), [[30, 1, 300]], 'the week in which the fetched readings rise more');
    assert.deepEqual(used('2026-W44'), [[20, 1, 200]], 'the week in which the status line rises more');
    assert.deepEqual(used('2026-W45'), [[10, 1, 200]], 'the tie');
    // The pairs hold the used source only: no pair crosses from one to the other, and none of the other source is left.
    const usable = rate.pairs.filter((pair) => pair.usable).map((pair) => [pair.first.observedAt, pair.second.observedAt]).sort();
    assert.deepEqual(usable, [['2026-10-21T14:00:00.000Z', '2026-10-21T16:00:00.000Z'], ['2026-10-28T10:00:00.000Z', '2026-10-28T12:00:00.000Z'],
      ['2026-11-04T10:00:00.000Z', '2026-11-04T12:00:00.000Z']]);
    const hourOf = (at: string): number => new Date(at).getUTCHours();
    for (const pair of rate.pairs) {
      assert.equal(hourOf(pair.first.observedAt) < 13, hourOf(pair.second.observedAt) < 13, 'a pair crosses from one source to the other');
      assert.equal(hourOf(pair.second.observedAt) < 13, pair.week !== '2026-W43', `a pair of the source not used in ${pair.week}`);
    }
    assert.equal(rate.summaries.filter((summary) => summary.model === null).length, 1, 'one limit gives more than one summary');
  });
});

test('QF10: the rise of a source in a week is the sum of its usable pairs', async () => {
  await withStore((store) => {
    // The status line rises twice by 6, the fetched readings once by 10.
    for (const [percent, hour] of [[10, '08'], [16, '09'], [22, '10']] as const) add(store, { percent, at: `2026-11-04T${hour}:00:00.000Z` });
    add(store, { source: 'claudeUsage', percent: 10, at: '2026-11-04T14:00:00.000Z' });
    add(store, { source: 'claudeUsage', percent: 20, at: '2026-11-04T16:00:00.000Z' });
    assert.deepEqual(weekOf(rateOnBothPaths(store), '2026-W45').map((row) => [row.percentDelta, row.usablePairs]), [[12, 2]]);
  });
});

test('QF10: drift compares one row for the limit, from the source used in each week', async () => {
  await withStore((store) => {
    addThreeWeeks(store);
    const { rows } = buildDrift(store, { timeZone: 'UTC' }, now);
    // 300 for 30 and 200 for 20 are 10 a percent; this week is 200 for 10.
    assert.deepEqual(rows.map((row) => [row.series.windowLabel, row.series.scope, row.trendPercent, row.status]), [['7d', 'all-models', 100, 'ok']]);
  });
});

test('QF10: readings of one model\'s limit are used in neither rate nor drift', async () => {
  await withStore((store) => {
    for (const [scope, from, to] of [['all-models', 10, 12], ['Fable', 10, 60]] as const) {
      add(store, { source: 'claudeUsage', severity: 'normal', scope, percent: from, at: '2026-11-04T10:00:00.000Z' });
      add(store, { source: 'claudeUsage', severity: 'normal', scope, percent: to, at: '2026-11-04T12:00:00.000Z' });
    }
    // Usage whose model id is the very name of the limit.
    addTokens(store, '2026-11-04T11:00:00.000Z', 100, 'Fable');
    const rate = rateOnBothPaths(store);
    assert.deepEqual(rate.pairs.map((pair) => [pair.series.scope, pair.percentDelta]), [['all-models', 2]]);
    assert.deepEqual([...new Set(rate.weeks.map((row) => row.series.scope))], ['all-models']);
    assert.deepEqual(buildDrift(store, { timeZone: 'UTC' }, now).rows.map((row) => row.series.scope), ['all-models']);
  });
});

test('QF10: with status line readings alone, rate says what it said and names no new counter', async () => {
  await withStore((store) => {
    add(store, { percent: 10, at: '2026-11-04T10:00:00.000Z' });
    add(store, { percent: 20, at: '2026-11-04T12:00:00.000Z' });
    addTokens(store, '2026-11-04T11:00:00.000Z', 100);
    const rate = rateOnBothPaths(store);
    assert.deepEqual(Object.keys(rate.pairs[0] ?? {}), ['series', 'week', 'first', 'second', 'percentDelta', 'usable', 'reason', 'tokens', 'subagentTokens', 'cost', 'unpriced', 'models']);
    assert.deepEqual(Object.keys(rate.weeks[0] ?? {}), ['series', 'week', 'model', 'usablePairs', 'resetPairs', 'noRisePairs', 'percentDelta', 'tokens', 'tokensPerPercent',
      'costMicroUnits', 'apiEquivalentPerPercent', 'unpriced', 'subagentShare']);
  });
});
