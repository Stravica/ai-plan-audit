import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { formatDriftCsv, formatDriftNdjson, formatDriftTable } from '../../../cli/src/verbs/drift.js';
import { formatRateCsv, formatRateNdjson, formatRateTable } from '../../../cli/src/verbs/rate.js';
import { buildDrift } from '../drift/index.js';
import { makeQuotaObservation } from '../quota/index.js';
import { buildQuota } from '../quota/report.js';
import { openStore, type RecordQuery, type Store, type StoreRecord } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';
import { buildRate } from './index.js';

const fixture = path.resolve('packages', 'engine', 'src', 'quota', 'fixtures', 'four-weeks');
const realShapeFixture = path.resolve('packages', 'engine', 'src', 'quota', 'fixtures', 'real-shape');
const zoneCase = `
const { pathToFileURL } = await import('node:url');
const path = await import('node:path');
const [{ openStore }, { makeQuotaObservation }, { buildRate }] = await Promise.all([
  import(pathToFileURL(path.resolve('dist-test/packages/engine/src/store/index.js')).href),
  import(pathToFileURL(path.resolve('dist-test/packages/engine/src/quota/index.js')).href),
  import(pathToFileURL(path.resolve('dist-test/packages/engine/src/rate/index.js')).href),
]);
const { buildDrift } = await import(pathToFileURL(path.resolve('dist-test/packages/engine/src/drift/index.js')).href);
const store = await openStore({ storeOverride: process.env.AIPLANAUDIT_RATE_ZONE_STORE });
const derived = process.env.AIPLANAUDIT_RATE_ZONE_CASE === 'derived';
const dates = derived ? ['2026-10-28', '2026-11-04', '2026-11-11']
  : ['2026-10-14', '2026-10-21', '2026-10-28', '2026-11-04'];
for (const [week, observedDay] of dates.entries()) {
  const resetsAt = \`2026-12-\${String(week + 1).padStart(2, '0')}T00:00:00.000Z\`;
  for (const [hour, usedPercent] of [[10, 10], [12, 20]]) {
    store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt,
      observedAt: \`\${observedDay}T\${hour}:00:00.000Z\`, scope: 'all-models', source: 'rollout' }));
  }
  const at = \`\${observedDay}T11:00:00.000Z\`;
  store.insertRecord({ id: \`record-\${week}\`, vendor: 'codex', machineId: store.machineId,
    accountId: 'synthetic-account', sessionId: \`session-\${week}\`, parentSessionId: null, projectKey: null,
    model: 'gpt-5', tier: 'standard', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0,
    cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at, localDay: observedDay,
    readerVersion: 'synthetic-1', sourceFile: 'synthetic', sourceOffset: week + 1 });
}
const rate = buildRate(store, {}, new Date('2026-11-11T12:00:00.000Z'));
const summary = rate.summaries.find((row) => row.model === null);
const drift = buildDrift(store, {}, new Date('2026-11-11T12:00:00.000Z')).rows.find((row) => row.series.accountId === 'synthetic-account');
process.stdout.write(JSON.stringify(derived
  ? { medianWeeks: summary?.medianWeeks, rateStatus: summary?.status, driftStatus: drift?.status, driftCause: drift?.cause }
  : summary?.medianWeeks));
await store.close();
`;

interface RealShapeSeries {
  accountId: string;
  scope: string;
  windowLabel: string;
  windowMinutes: number;
  startAt: string;
  intervalMinutes: number;
  observationCount: number;
  usablePairIndices: number[];
  resetPairIndices: number[];
  missingRecordPairIndices: number[];
}

test('four-week baseline labels stay fixed across host time zones', async () => {
  await withTempFolder(async (folder) => {
    for (const timeZone of ['UTC', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles']) {
      const storeFolder = path.join(folder, timeZone.replace('/', '-'));
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', zoneCase], {
        encoding: 'utf8', env: { ...process.env, TZ: timeZone, HOME: folder, USERPROFILE: folder,
          CLAUDE_CONFIG_DIR: path.join(folder, 'claude'), CODEX_HOME: path.join(folder, 'codex'),
          AIPLANAUDIT_HOME: path.join(folder, 'audit'), AIPLANAUDIT_RATE_ZONE_STORE: storeFolder },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), ['2026-W42', '2026-W43', '2026-W44', '2026-W45'], timeZone);
    }
  });
});

test('the last two complete weeks support rate and drift in every host time zone', async () => {
  await withTempFolder(async (folder) => {
    for (const timeZone of ['UTC', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles']) {
      const storeFolder = path.join(folder, timeZone.replace('/', '-'));
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', zoneCase], {
        encoding: 'utf8', env: { ...process.env, TZ: timeZone, HOME: folder, USERPROFILE: folder,
          CLAUDE_CONFIG_DIR: path.join(folder, 'claude'), CODEX_HOME: path.join(folder, 'codex'),
          AIPLANAUDIT_HOME: path.join(folder, 'audit'), AIPLANAUDIT_RATE_ZONE_STORE: storeFolder,
          AIPLANAUDIT_RATE_ZONE_CASE: 'derived' },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { medianWeeks: ['2026-W44', '2026-W45'], rateStatus: 'ok',
        driftStatus: 'ok', driftCause: 'unexplained' }, timeZone);
    }
  });
});

interface RealShapeDefinition {
  header: string;
  now: string;
  expected: {
    observations: number;
    records: number;
    pairs: { total: number; usable: number; reset: number; noRise: number };
    windows: Record<string, number>;
    observationWeeks: number;
    currentWeek: string;
    completeWeeks: string[];
  };
  series: RealShapeSeries[];
}

async function buildRealShapeStore(folder: string): Promise<{ store: Store; definition: RealShapeDefinition }> {
  const definition = JSON.parse(await readFile(path.join(realShapeFixture, 'shape.json'), 'utf8')) as RealShapeDefinition;
  const fixtureReadme = await readFile(path.join(realShapeFixture, 'README.md'), 'utf8');
  assert.match(definition.header, /Synthetic fixture mirroring Codex CLI 0\.166\.0/);
  assert.match(fixtureReadme, /This fixture is synthetic/);
  assert.match(fixtureReadme, /Codex CLI 0\.166\.0/);
  const store = await openStore({ storeOverride: folder });
  let recordOffset = 0;
  for (const [seriesIndex, series] of definition.series.entries()) {
    const usable = new Set(series.usablePairIndices);
    const resets = new Set(series.resetPairIndices);
    const missingRecords = new Set(series.missingRecordPairIndices);
    const start = Date.parse(series.startAt);
    const step = series.intervalMinutes * 60_000;
    let usedPercent = 10;
    let resetNumber = 0;
    for (let observationIndex = 0; observationIndex < series.observationCount; observationIndex += 1) {
      if (observationIndex > 0 && resets.has(observationIndex)) {
        resetNumber += 1;
        usedPercent = 0;
      } else if (observationIndex > 0 && usable.has(observationIndex)) {
        usedPercent += 1;
      }
      const observedAt = new Date(start + observationIndex * step).toISOString();
      const resetsAt = new Date(Date.UTC(2027, resetNumber, seriesIndex + 1)).toISOString();
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
        accountId: series.accountId, windowLabel: series.windowLabel, windowMinutes: series.windowMinutes,
        usedPercent, resetsAt, observedAt, scope: series.scope, source: 'rollout' }));
      if (observationIndex === 0 || missingRecords.has(observationIndex)) continue;
      recordOffset += 1;
      const at = new Date(start + (observationIndex - 0.5) * step).toISOString();
      store.insertRecord({ id: `synthetic-record-${recordOffset}`, vendor: 'codex', machineId: store.machineId,
        accountId: series.accountId, sessionId: `synthetic-session-${seriesIndex}`, parentSessionId: null,
        projectKey: null, model: series.scope, tier: 'standard', inputTokens: 15_000, outputTokens: 0,
        cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at,
        localDay: at.slice(0, 10), readerVersion: 'synthetic-1', sourceFile: 'synthetic-real-shape',
        sourceOffset: recordOffset });
    }
  }
  return { store, definition };
}

test('synthetic real shape explains when a rate summary lacks enough data', async () => {
  await withTempFolder(async (folder) => {
    const { store, definition } = await buildRealShapeStore(folder);
    assert.equal(store.quotaObservations().length, definition.expected.observations);
    assert.equal(store.records().length, definition.expected.records);
    const rate = buildRate(store, { timeZone: 'UTC' }, new Date(definition.now));
    assert.equal(rate.pairs.length, definition.expected.pairs.total);
    assert.deepEqual(Object.fromEntries(['usable', 'reset', 'noRise'].map((reason) => [reason,
      rate.pairs.filter((pair) => pair.reason === reason).length])), {
      usable: definition.expected.pairs.usable,
      reset: definition.expected.pairs.reset,
      noRise: definition.expected.pairs.noRise,
    });
    assert.deepEqual(Object.fromEntries([...new Set(rate.pairs.map((pair) => pair.series.windowLabel))].sort().map((label) =>
      [label, store.quotaObservations().filter((row) => row.windowLabel === label).length])), definition.expected.windows);
    assert.equal(new Set(rate.pairs.flatMap((pair) => [pair.week])).size, definition.expected.observationWeeks);
    const primary = rate.summaries.find((summary) => summary.series.accountId === 'synthetic-account-a'
      && summary.series.windowLabel === '7d' && summary.model === null);
    const pairIntervalsWithRecords = definition.series.reduce((count, series) =>
      count + series.observationCount - 1 - series.missingRecordPairIndices.length, 0);
    assert.equal(pairIntervalsWithRecords, definition.expected.records);
    assert.equal(rate.currentWeek, definition.expected.currentWeek);
    assert.deepEqual(primary?.medianWeeks, definition.expected.completeWeeks);
    assert.equal(primary?.current?.usablePairs, 0);
    assert.equal(primary?.status, 'not enough data');
    const usableBySeriesAndWeek = rate.weeks.filter((week) => week.model === null && week.usablePairs > 0)
      .map((week) => `${week.series.accountId}:${week.series.windowLabel}:${week.week}=${week.usablePairs}`);
    assert.deepEqual(usableBySeriesAndWeek, [
      'synthetic-account-a:7d:2026-W11=1',
      'synthetic-account-a:7d:2026-W15=1',
      'synthetic-account-a:7d:2026-W19=1',
      'synthetic-account-a:7d:2026-W23=1',
      'synthetic-account-a:7d:2026-W26=1',
      'synthetic-account-a:7d:2026-W30=1',
      'synthetic-account-a:7d:2026-W43=1',
      'synthetic-account-a:7d:2026-W44=1',
      'synthetic-account-a:7d:2026-W45=1',
    ]);
    process.stdout.write(`rate shape: observations ${store.quotaObservations().length}, records ${store.records().length}, `
      + `pairs ${rate.pairs.length} (usable ${definition.expected.pairs.usable}, reset ${definition.expected.pairs.reset}, `
      + `noRise ${definition.expected.pairs.noRise}), pair intervals with records ${pairIntervalsWithRecords}, `
      + `usable pairs with tokens ${rate.pairs.filter((pair) => pair.tokens.total > 0).length}, `
      + `weeks ${definition.expected.observationWeeks}, current ${rate.currentWeek}, baseline ${primary?.medianWeeks.join(',')}, `
      + `current usable ${primary?.current?.usablePairs}; weekly ${usableBySeriesAndWeek.join(',')}` + '\n');
    const latest = store.quotaObservations().filter((row) => row.accountId === 'synthetic-account-a' && row.windowLabel === '7d')
      .sort((left, right) => left.observedAt.localeCompare(right.observedAt)).at(-1);
    assert.ok(latest);
    const latestInput = { ...latest };
    Reflect.deleteProperty(latestInput, 'quotaObservationId');
    const currentObservedAt = '2026-11-14T12:00:00.000Z';
    store.insertQuotaObservation(makeQuotaObservation({ ...latestInput,
      observedAt: currentObservedAt, usedPercent: latest.usedPercent + 1 }));
    store.insertRecord({ id: 'synthetic-current-record', vendor: 'codex', machineId: store.machineId,
      accountId: latest.accountId, sessionId: 'synthetic-current-session', parentSessionId: null, projectKey: null,
      model: latest.scope, tier: 'standard', inputTokens: 15_000, outputTokens: 0, cacheReadTokens: 0,
      cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at: '2026-11-14T08:00:00.000Z',
      localDay: '2026-11-14', readerVersion: 'synthetic-1', sourceFile: 'synthetic-real-shape', sourceOffset: 205 });
    const withCurrentRate = buildRate(store, { timeZone: 'UTC' }, new Date(definition.now));
    const updated = withCurrentRate.summaries.find((summary) => summary.series.accountId === 'synthetic-account-a'
      && summary.series.windowLabel === '7d' && summary.model === null);
    assert.equal(updated?.current?.usablePairs, 1);
    assert.deepEqual(updated?.medianWeeks, definition.expected.completeWeeks);
    assert.equal(updated?.status, 'ok');
    process.stdout.write(`rate condition: one same-series current-week usable pair changes status to ${updated?.status}` + '\n');
    await store.close();
  });
});

test('rate pairs records by parsed instant instead of timestamp text', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const accountId = 'synthetic-account';
    for (const [observedAt, usedPercent] of [
      ['2026-10-30T10:00:00.000Z', 10], ['2026-10-30T12:00:00.000Z', 20], ['2026-10-30T14:00:00.000Z', 30],
    ] as const) store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId,
      windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt: '2026-10-30T15:00:00.000Z', observedAt,
      scope: 'all-models', source: 'rollout' }));
    for (const [id, at, inputTokens] of [
      ['offset', '2026-10-30T16:30:00.000+05:00', 1_000], ['utc', '2026-10-30T12:30:00.000Z', 1],
    ] as const) store.insertRecord({ id, vendor: 'codex', machineId: store.machineId, accountId, sessionId: id,
      parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens, outputTokens: 0,
      cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at,
      localDay: '2026-10-30', readerVersion: 'codex-1', sourceFile: 'synthetic', sourceOffset: inputTokens });
    const rate = buildRate(store, { until: '2026-10-30T23:59:59.999Z' }, new Date('2026-10-30T23:59:59.999Z'));
    assert.deepEqual(rate.pairs.map((pair) => pair.tokens.total), [1_000, 1]);
    await store.close();
  });
});

test('model-scoped Codex observations form separate series with only matching model records', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    for (const [scope, percentages] of [['gpt-model-a', [10, 20]], ['gpt-model-b', [40, 42]]] as const) {
      for (const [index, usedPercent] of percentages.entries()) {
        store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
          accountId: 'account', windowLabel: '5h', windowMinutes: 300, usedPercent,
          resetsAt: '2026-11-14T20:00:00.000Z', observedAt: `2026-11-14T${10 + index * 2}:00:00.000Z`,
          scope, source: 'rollout' }));
      }
    }
    for (const [model, tokens, minute] of [['gpt-model-a', 100, '11'], ['gpt-model-b', 40, '11']] as const) {
      const at = `2026-11-14T${minute}:00:00.000Z`;
      store.insertRecord({ id: model, vendor: 'codex', machineId: store.machineId, accountId: 'account',
        sessionId: model, parentSessionId: null, projectKey: null, model, tier: 'standard', inputTokens: tokens,
        outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
        at, localDay: '2026-11-14', readerVersion: 'codex-1', sourceFile: 'synthetic', sourceOffset: tokens });
    }
    const rate = buildRate(store, {}, new Date('2026-11-15T00:00:00.000Z'));
    assert.deepEqual(rate.pairs.map((pair) => [pair.series.scope, pair.tokens.total, pair.percentDelta]).sort(), [
      ['gpt-model-a', 100, 10], ['gpt-model-b', 40, 2],
    ]);
    assert.equal(rate.pairs.length, 2);
    await store.close();
  });
});

test('rate streams the observation span instead of collecting its records', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    for (const [observedAt, usedPercent] of [
      ['2026-11-14T10:00:00.000Z', 10], ['2026-11-14T12:00:00.000Z', 20],
    ] as const) store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', windowLabel: '5h', windowMinutes: 300, usedPercent,
      resetsAt: '2026-11-14T15:00:00.000Z', observedAt, scope: 'all-models', source: 'rollout' }));
    const at = '2026-11-14T11:00:00.000Z';
    store.insertRecord({ id: 'synthetic-record', vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', sessionId: 'synthetic-session', parentSessionId: null, projectKey: null,
      model: 'gpt-5', tier: 'standard', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
      cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at, localDay: '2026-11-14',
      readerVersion: 'synthetic-1', sourceFile: 'synthetic', sourceOffset: 1 });
    const iterateRecords = store.iterateRecords.bind(store);
    let iterations = 0;
    const wrapped: Store = { ...store,
      queryRecords: () => { throw new Error('rate collected the observation span'); },
      iterateRecords: (query: RecordQuery) => { iterations += 1; return iterateRecords(query); } };
    const rate = buildRate(wrapped, {}, new Date('2026-11-15T00:00:00.000Z'));
    assert.equal(iterations, 1);
    assert.equal(rate.pairs[0]?.tokens.total, 120);
    await store.close();
  });
});

test('compact rate build preserves weekly output without retaining pairs', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    for (const [observedAt, usedPercent] of [
      ['2026-11-14T10:00:00.000Z', 10], ['2026-11-14T12:00:00.000Z', 20],
    ] as const) store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', windowLabel: '5h', windowMinutes: 300, usedPercent,
      resetsAt: '2026-11-14T15:00:00.000Z', observedAt, scope: 'all-models', source: 'rollout' }));
    const at = '2026-11-14T11:00:00.000Z';
    store.insertRecord({ id: 'synthetic-record', vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', sessionId: 'synthetic-session', parentSessionId: null, projectKey: null,
      model: 'gpt-5', tier: 'standard', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
      cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at, localDay: '2026-11-14',
      readerVersion: 'synthetic-1', sourceFile: 'synthetic', sourceOffset: 1 });
    const now = new Date('2026-11-15T00:00:00.000Z');
    const retained = buildRate(store, {}, now);
    const wrapped = { ...store,
      quotaObservations: () => { throw new Error('compact rate collected quota observations'); },
      iterateQuotaObservations: function* () { yield* store.quotaObservations(); } } as Store;
    const compact = buildRate(wrapped, {}, now, false);
    assert.deepEqual(compact.weeks, retained.weeks);
    assert.deepEqual(compact.summaries, retained.summaries);
    assert.deepEqual(compact.pairs, []);
    await store.close();
  });
});

test('rate and drift resolve relative bounds from one captured now', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const accountId = 'synthetic-account';
    for (const [observedAt, usedPercent] of [
      ['2026-11-07T10:00:00.000Z', 10], ['2026-11-07T12:00:00.000Z', 20],
    ] as const) store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId,
      windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt: '2026-11-07T15:00:00.000Z', observedAt,
      scope: 'all-models', source: 'rollout' }));
    const at = '2026-11-07T11:00:00.000Z';
    store.insertRecord({ id: 'recent', vendor: 'codex', machineId: store.machineId, accountId, sessionId: 'recent',
      parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 100, outputTokens: 0,
      cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at,
      localDay: '2026-11-07', readerVersion: 'codex-1', sourceFile: 'synthetic', sourceOffset: 1 });
    const now = new Date('2026-11-15T12:00:00.000Z');
    assert.equal(buildRate(store, { since: '30d' }, now).pairs.length, 1);
    assert.equal(buildDrift(store, { since: '30d' }, now).rows.length, 1);
    assert.equal(buildRate(store, { until: '7d' }, now).currentWeek, '2026-W45');
    assert.equal(buildDrift(store, { until: '7d' }, now).rows[0]?.currentWeek, '2026-W45');
    await store.close();
  });
});

test('model filters derived rows without removing all-models quota pairs', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const accountId = 'synthetic-account';
    for (const [observedAt, usedPercent] of [
      ['2026-10-30T10:00:00.000Z', 10], ['2026-10-30T12:00:00.000Z', 20],
    ] as const) store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId,
      windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt: '2026-10-30T15:00:00.000Z', observedAt,
      scope: 'all-models', source: 'rollout' }));
    const at = '2026-10-30T11:00:00.000Z';
    store.insertRecord({ id: 'model-row', vendor: 'codex', machineId: store.machineId, accountId, sessionId: 'model-row',
      parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 100, outputTokens: 0,
      cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at,
      localDay: '2026-10-30', readerVersion: 'codex-1', sourceFile: 'synthetic', sourceOffset: 1 });
    const options = { model: 'gpt-5', until: '2026-10-30T23:59:59.999Z' };
    const now = new Date('2026-10-30T23:59:59.999Z');
    const rate = buildRate(store, options, now);
    assert.equal(rate.pairs.length, 1);
    assert.deepEqual(rate.weeks.map((row) => row.model), ['gpt-5']);
    assert.equal(buildDrift(store, options, now).rows.length, 1);
    await store.close();
  });
});

test('rate and drift aggregate unknown event types without reading raw events', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    for (const [sourceOffset, eventKind] of [[1, 'future-one'], [2, 'future-two'], [3, 'future-two']] as const) {
      store.insertRawEvent({ vendor: 'codex', sourceFile: 'synthetic', sourceOffset, sniffedVersion: 'future',
        readerVersion: 'codex-2', eventKind, becameRecord: false, envelope: '{}' });
    }
    const wrapped: Store = { ...store, rawEvents: () => { throw new Error('rawEvents must not be read'); } };
    assert.equal(buildRate(wrapped, {}).coverage.unknownEventTypes, 2);
    assert.equal(buildDrift(wrapped, {}).coverage.unknownEventTypes, 2);
    await store.close();
  });
});

test('rate and drift report not enough data when the current week is empty', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const accountId = 'synthetic-account';
    const observations = [
      ['2026-10-19T10:00:00.000Z', 10, '2026-10-20T00:00:00.000Z'],
      ['2026-10-19T12:00:00.000Z', 20, '2026-10-20T00:00:00.000Z'],
      ['2026-10-26T10:00:00.000Z', 10, '2026-10-27T00:00:00.000Z'],
      ['2026-10-26T12:00:00.000Z', 20, '2026-10-27T00:00:00.000Z'],
    ] as const;
    for (const [observedAt, usedPercent, resetsAt] of observations) store.insertQuotaObservation(makeQuotaObservation({
      vendor: 'codex', machineId: store.machineId, accountId, windowLabel: '5h', windowMinutes: 300, usedPercent,
      resetsAt, observedAt, scope: 'all-models', source: 'rollout',
    }));
    for (const [id, at] of [['first', '2026-10-19T11:00:00.000Z'], ['second', '2026-10-26T11:00:00.000Z']] as const) {
      store.insertRecord({ id, vendor: 'codex', machineId: store.machineId, accountId, sessionId: id,
        parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 100, outputTokens: 0,
        cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at,
        localDay: at.slice(0, 10), readerVersion: 'codex-1', sourceFile: 'synthetic', sourceOffset: id === 'first' ? 1 : 2 });
    }
    const now = new Date('2026-11-04T12:00:00.000Z');
    const summary = buildRate(store, {}, now).summaries.find((row) => row.model === null);
    assert.equal(summary?.medianWeeks.length, 2);
    assert.equal(summary?.status, 'not enough data');
    assert.equal(buildDrift(store, {}, now).rows[0]?.status, 'not enough data');
    await store.close();
  });
});

test('drift names the larger qualifying shift and model mix wins an exact tie', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const addObservation = (accountId: string, observedAt: string, usedPercent: number, reset: string) =>
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId,
        windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt: reset, observedAt,
        scope: 'all-models', source: 'rollout' }));
    let offset = 0;
    const addRecord = (accountId: string, at: string, model: string, tokens: number, child: boolean) => {
      offset += 1;
      store.insertRecord({ id: `${accountId}-${offset}`, vendor: 'codex', machineId: store.machineId, accountId,
        sessionId: `${accountId}-${offset}`, parentSessionId: child ? 'parent' : null, projectKey: null, model,
        tier: 'standard', inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0, reasoningTokens: 0, at, localDay: at.slice(0, 10), readerVersion: 'codex-1',
        sourceFile: 'synthetic', sourceOffset: offset });
    };
    for (const day of ['2026-10-12', '2026-10-19']) {
      addObservation('subagent-larger', `${day}T10:00:00.000Z`, 10, `${day}T20:00:00.000Z`);
      addObservation('subagent-larger', `${day}T12:00:00.000Z`, 20, `${day}T20:00:00.000Z`);
      addObservation('subagent-larger', `${day}T14:00:00.000Z`, 30, `${day}T20:00:00.000Z`);
      addRecord('subagent-larger', `${day}T11:00:00.000Z`, 'gpt-6-sol', 100, false);
      addRecord('subagent-larger', `${day}T13:00:00.000Z`, 'gpt-6-astra', 100, false);
      addObservation('model-larger', `${day}T10:00:00.000Z`, 10, `${day}T20:00:00.000Z`);
      addObservation('model-larger', `${day}T12:00:00.000Z`, 20, `${day}T20:00:00.000Z`);
      addRecord('model-larger', `${day}T11:00:00.000Z`, 'gpt-6-sol', 100, false);
      addObservation('exact-tie', `${day}T10:00:00.000Z`, 10, `${day}T20:00:00.000Z`);
      addObservation('exact-tie', `${day}T12:00:00.000Z`, 20, `${day}T20:00:00.000Z`);
      addRecord('exact-tie', `${day}T11:00:00.000Z`, 'gpt-6-sol', 100, false);
    }
    const current = '2026-10-26';
    for (const accountId of ['subagent-larger', 'model-larger', 'exact-tie']) {
      addObservation(accountId, `${current}T10:00:00.000Z`, 10, `${current}T20:00:00.000Z`);
      addObservation(accountId, `${current}T12:00:00.000Z`, 20, `${current}T20:00:00.000Z`);
    }
    addRecord('subagent-larger', `${current}T11:00:00.000Z`, 'gpt-6-astra', 200, true);
    addRecord('model-larger', `${current}T10:45:00.000Z`, 'gpt-6-astra', 100, false);
    addRecord('model-larger', `${current}T11:15:00.000Z`, 'gpt-6-astra', 100, true);
    addRecord('exact-tie', `${current}T11:00:00.000Z`, 'gpt-6-astra', 200, true);
    const rows = buildDrift(store, {}, new Date('2026-10-30T12:00:00.000Z')).rows;
    assert.equal(rows.find((row) => row.series.accountId === 'subagent-larger')?.cause, 'subagentShare');
    assert.equal(rows.find((row) => row.series.accountId === 'model-larger')?.cause, 'modelMix');
    assert.equal(rows.find((row) => row.series.accountId === 'exact-tie')?.cause, 'modelMix');
    await store.close();
  });
});

test('rate and drift record iterations stay constant as observation pairs grow', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const accountId = 'synthetic-account';
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    for (let pair = 0; pair <= 400; pair += 1) {
      const observedAt = new Date(start + pair * 3_600_000).toISOString();
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId,
        windowLabel: '7d', windowMinutes: 10_080, usedPercent: pair / 10, resetsAt: '2026-01-08T00:00:00.000Z',
        observedAt, scope: 'all-models', source: 'rollout' }));
      if (pair === 0) continue;
      for (let recordIndex = 0; recordIndex < 10; recordIndex += 1) {
        const at = new Date(start + (pair - 1) * 3_600_000 + (recordIndex + 1) * 300_000).toISOString();
        const record: StoreRecord = { id: `record-${pair}-${recordIndex}`, vendor: 'codex', machineId: store.machineId,
          accountId, sessionId: `session-${pair}`, parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard',
          inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
          reasoningTokens: 0, at, localDay: at.slice(0, 10), readerVersion: 'synthetic-1', sourceFile: 'synthetic',
          sourceOffset: pair * 10 + recordIndex };
        store.insertRecord(record);
      }
    }
    const recordReads = (run: (wrapped: Store) => unknown, pairCount: number): number => {
      const original = store.iterateRecords.bind(store);
      let calls = 0;
      const wrapped = { ...store, records: () => { throw new Error('full records read'); },
        queryRecords: () => { throw new Error('collected record query'); },
        iterateRecords: (query: RecordQuery) => { calls += 1; return original(query); } };
      run(wrapped);
      assert.ok(calls <= 2, `${pairCount} pairs iterated records ${calls} times`);
      return calls;
    };
    const until = (pairCount: number): string => new Date(start + pairCount * 3_600_000).toISOString();
    const rate100 = recordReads((wrapped) => buildRate(wrapped, { until: until(100) }), 100);
    const rate400 = recordReads((wrapped) => buildRate(wrapped, { until: until(400) }), 400);
    assert.equal(rate400, rate100, 'rate record iterations must not grow with observation pair count');
    assert.deepEqual([rate100, rate400], [1, 1]);
    const drift100 = recordReads((wrapped) => buildDrift(wrapped, { until: until(100) }), 100);
    const drift400 = recordReads((wrapped) => buildDrift(wrapped, { until: until(400) }), 400);
    assert.equal(drift400, drift100, 'drift record iterations must not grow with observation pair count');
    assert.deepEqual([drift100, drift400], [1, 1]);
    await store.close();
  });
});

test('four-week fixture builder pins quota rates reset median trend and drift', async () => {
  await withTempFolder(async (root) => {
    const config = path.join(root, 'config');
    const codex = path.join(root, 'codex-empty');
    const audit = path.join(root, 'audit');
    const storeFolder = path.join(root, 'store');
    await Promise.all([mkdir(config), mkdir(codex), mkdir(audit)]);
    const built = spawnSync(process.execPath, ['scripts/build-four-week-fixture.mjs', storeFolder], {
      encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config,
        CODEX_HOME: codex, AIPLANAUDIT_HOME: audit },
    });
    assert.equal(built.status, 0, built.stderr);
    const fixtureStore = await openStore({ storeOverride: storeFolder });
    const observations = fixtureStore.quotaObservations().sort((left, right) => {
      const stable = ({ quotaObservationId: _id, machineId: _machine, ...row }: typeof left): string => JSON.stringify(row);
      return stable(left).localeCompare(stable(right));
    });
    for (const [index, observation] of observations.entries()) {
      fixtureStore.database.run('UPDATE quotaObservations SET quotaObservationId = ?, machineId = ? WHERE quotaObservationId = ?',
        [`fixture-observation-${String(index).padStart(4, '0')}`, 'fixture-machine', observation.quotaObservationId]);
    }
    fixtureStore.database.run('UPDATE records SET machineId = ?', ['fixture-machine']);
    fixtureStore.database.run("UPDATE meta SET value = ? WHERE key = 'machineId'", ['fixture-machine']);
    await fixtureStore.close();
    const known = JSON.parse(await readFile(path.join(fixture, 'known-totals.json'), 'utf8')) as {
      until: string;
      claude: { weeklyTotalTokensPerPercent: Record<string, number>; fourWeekMedianTokensPerPercent: number;
        weeklyApiMicroUnitsPerPercent: Record<string, number>;
        weeklyTokensPerPercentByKind: Record<string, Record<string, number>>;
        trendPercent: number; resetWeek: string; driftFlagged: boolean; driftCause: string };
      codex: { weeklyTotalTokensPerPercent: Record<string, number>; fourWeekMedianTokensPerPercent: number;
        weeklyApiMicroUnitsPerPercent: Record<string, number>;
        weeklyTokensPerPercentByKind: Record<string, Record<string, number>>;
        trendPercent: number; resetWeek: string; driftFlagged: boolean; driftCause: string };
    };
    const store = await openStore({ storeOverride: storeFolder, readonly: true });
    const now = new Date('2026-10-30T23:59:59.999Z');
    const rate = buildRate(store, { until: known.until }, now);
    for (const vendor of ['claude', 'codex'] as const) {
      const expected = known[vendor];
      for (const [week, total] of Object.entries(expected.weeklyTotalTokensPerPercent)) {
        const row = rate.weeks.find((item) => item.series.vendor === vendor && item.model === null && item.week === week);
        assert.equal(row?.tokensPerPercent?.total, total, `${vendor} ${week}`);
        assert.deepEqual(row?.tokensPerPercent, expected.weeklyTokensPerPercentByKind[week]);
        assert.equal(row?.apiEquivalentPerPercent?.microUnits, expected.weeklyApiMicroUnitsPerPercent[week]);
      }
      const summary = rate.summaries.find((item) => item.series.vendor === vendor && item.model === null);
      assert.equal(summary?.median?.tokensPerPercent.total, expected.fourWeekMedianTokensPerPercent);
      assert.ok(Math.abs((summary?.trendPercent ?? 0) - expected.trendPercent) < 0.000001);
      assert.equal(rate.weeks.find((item) => item.series.vendor === vendor && item.week === expected.resetWeek && item.model === null)?.resetPairs, 1);
    }
    const drift = buildDrift(store, { until: known.until }, now);
    for (const vendor of ['claude', 'codex'] as const) {
      const row = drift.rows.find((item) => item.series.vendor === vendor);
      assert.equal(row?.flagged, known[vendor].driftFlagged);
      assert.equal(row?.cause, known[vendor].driftCause);
      assert.equal(row?.chatShare, 'not measured');
    }
    // The price snapshot's id and date are read from the output's own coverage, so a new snapshot moves no digest.
    const { priceSnapshotId, priceSnapshotDate } = rate.coverage;
    assert.match(priceSnapshotId, /^p-\d{4}$/);
    assert.match(priceSnapshotDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual([drift.coverage.priceSnapshotId, drift.coverage.priceSnapshotDate], [priceSnapshotId, priceSnapshotDate]);
    for (const output of [JSON.stringify(rate), JSON.stringify(drift)]) {
      assert.ok(output.includes(priceSnapshotId) && output.includes(priceSnapshotDate), 'the output carries no price snapshot');
    }
    const stable = (value: string): string => value.replaceAll(store.machineId, '<machine>')
      .replaceAll(priceSnapshotId, 'p-<snapshot>').replaceAll(priceSnapshotDate, '<snapshot date>')
      .replace(/r-[a-f0-9]{24}/g, 'r-<receipt>');
    const digest = (value: string): string => createHash('sha256').update(stable(value)).digest('hex');
    const outputDigests = {
      rateTable: digest(formatRateTable(rate)),
      rateJson: digest(JSON.stringify(rate)),
      rateCsv: digest(formatRateCsv(rate)),
      rateNdjson: digest(formatRateNdjson(rate)),
      driftTable: digest(formatDriftTable(drift)),
      driftJson: digest(JSON.stringify(drift)),
      driftCsv: digest(formatDriftCsv(drift)),
      driftNdjson: digest(formatDriftNdjson(drift)),
    };
    assert.deepEqual(outputDigests, {
      rateTable: 'cd0373dec0cc32bb70af129c0538405a0927a4893176f744b6997740e31fb22c',
      rateJson: '2d3666c8e2a989b8cc131034b3970ab54b9acd5b44db0ab4838404fe165f6139',
      rateCsv: '40d419cefc8c2147d32054098aae665ce749a5b745612ad94fa5f7b6e073abc3',
      rateNdjson: '32537ca5e88ffe374fb258f5a63b0919e1a8e14a2f47026b9e8ebfd03da4eaa4',
      driftTable: '00abd2ecdf9da81ce86276f88f1c212778b5bb17aa06f11cf7ba4f6346be6694',
      driftJson: '21e047b7e1e8e54c8348af9633e61946c4ced9510a4217fc3151581308c194d7',
      driftCsv: 'ace35aa53b3cee8a716e11499d6cae38fc73ca6a56b234d4f503107e3b9687f9',
      driftNdjson: '2a3499be639e0e415eb42e100bd931c416bc6d3f832a4ffccbe4d5a683e24fe6',
    });
    const quota = buildQuota(store, { until: known.until });
    assert.ok(quota.rows.some((row) => row.kind === 'observation' && row.vendor === 'claude' && row.windowLabel === '7d' && row.resetSinceObserved));
    const history = buildQuota(store, { since: '2026-09-28', until: known.until });
    assert.ok(history.rows.some((row) => row.kind === 'gap'));
    await store.close();
    const bytes = Buffer.concat(await Promise.all((await readdir(storeFolder)).map((file) => readFile(path.join(storeFolder, file)))));
    assert.equal(bytes.includes(Buffer.from('NEVER_STORE')), false);
  });
});

test('rate text says no rate for the selected week where a series has a median but no rise this week, and not enough data without a median', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    await Promise.all(['config', 'codex-empty', 'audit'].map((name) => mkdir(path.join(root, name))));
    const built = spawnSync(process.execPath, ['scripts/build-four-week-fixture.mjs', storeFolder], {
      encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'config'),
        CODEX_HOME: path.join(root, 'codex-empty'), AIPLANAUDIT_HOME: path.join(root, 'audit') },
    });
    assert.equal(built.status, 0, built.stderr);
    const store = await openStore({ storeOverride: storeFolder, readonly: true });
    try {
      // W45 has no quota rise yet; W41 to W44 give the median.
      const noRise = buildRate(store, { until: '2026-11-03' }, new Date('2026-11-03T23:59:59.999Z'));
      const claude = noRise.summaries.find((item) => item.series.vendor === 'claude' && item.model === null);
      assert.equal(claude?.median?.tokensPerPercent.total, 15);
      assert.equal(claude?.current?.tokensPerPercent ?? null, null);
      assert.equal(claude?.trendPercent, null);
      assert.equal(claude?.status, 'not enough data');
      const text = formatRateTable(noRise).split('\n');
      assert.ok(text.includes('claude 5h: median 15, trend no rate for the selected week'), text.join('\n'));
      assert.ok(text.includes('codex 5h: median 7.5, trend no rate for the selected week'), text.join('\n'));
      // Literal: rate.ts keeps this line in an unexported constant.
      assert.doesNotMatch(JSON.stringify(noRise), /no rate for the selected week/);
      assert.ok(formatDriftTable(buildDrift(store, { until: '2026-11-03' }, new Date('2026-11-03T23:59:59.999Z'))).split('\n')
        .includes('claude 5h: not enough data; chat share not measured'));
      // No rated prior week at all: no median, so still not enough data.
      const noMedian = formatRateTable(buildRate(store, { until: '2026-12-01' }, new Date('2026-12-01T23:59:59.999Z'))).split('\n');
      assert.ok(noMedian.includes('claude 5h: median not enough data, trend not enough data'), noMedian.join('\n'));
    } finally { await store.close(); }
  });
});
