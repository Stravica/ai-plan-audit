import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { buildQuota } from './report.js';
import { captureStatusline, codexQuotaObservations, makeQuotaObservation, statuslineQuotaObservations, windowLabel } from './index.js';
import { openStore, type Store } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';

test('window labels and stable observation ids keep copied rollout observations idempotent', async () => {
  assert.equal(windowLabel(300), '5h');
  assert.equal(windowLabel(10_080), '7d');
  assert.equal(windowLabel(43_200), '30d');
  assert.equal(windowLabel(90), '90m');
  assert.equal(windowLabel(0), '0m');
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    const row = makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId: 'account', windowLabel: '5h',
      windowMinutes: 300, usedPercent: 12.75, resetsAt: null, observedAt: '2026-11-14T09:00:00.000Z', scope: 'all-models', source: 'rollout' });
    assert.equal(store.insertQuotaObservation(row), true);
    assert.equal(store.insertQuotaObservation(row), false);
    assert.equal(store.quotaObservations().length, 1);
    await store.close();
  });
});

test('statusline capture keeps only reported percentages and reset times including spend', async () => {
  const payload = { session_id: 'SESSION_SENTINEL_NEVER_STORE', model: { id: 'MODEL_SENTINEL_NEVER_STORE' },
    rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1_798_000_000 },
      seven_day: { used_percentage: 41.25 }, spend_limit: { used_percentage: 62.8, resets_at: 1_799_000_000,
        used_usd: 'USED_USD_SENTINEL_NEVER_STORE', limit_usd: 'LIMIT_USD_SENTINEL_NEVER_STORE', period: 'PERIOD_SENTINEL_NEVER_STORE' } } };
  const rows = statuslineQuotaObservations(payload, 'machine', new Date('2026-11-14T12:00:00.000Z'));
  assert.deepEqual(rows.map((row) => [row.windowLabel, row.usedPercent]), [['5h', 23.5], ['7d', 41.25], ['spend', 62.8]]);
  assert.equal(rows[1]?.resetsAt, null);
  assert.equal(JSON.stringify(rows).includes('SENTINEL'), false);
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    assert.equal(captureStatusline(store, payload, new Date('2026-11-14T12:00:00.000Z')), 3);
    assert.equal(captureStatusline(store, payload, new Date('2026-11-14T12:00:00.000Z')), 0);
    const report = buildQuota(store, { vendor: 'claude' }, new Date('2026-11-14T12:00:01.000Z'));
    assert.equal(report.rows.filter((row) => row.kind === 'observation').length, 2);
    await store.close();
  });
});

test('Codex quota observations use the turn model and ignore limit identity fields', () => {
  const event = { timestamp: '2026-11-14T12:00:00.000Z', payload: { type: 'token_count', rate_limits: {
    primary: { used_percent: 12, window_minutes: 300, resets_at: 1_800_000_000,
      limit_id: 'identity-never-store', limit_name: 'identity-never-store' },
  } } };
  const read = codexQuotaObservations as unknown as (value: unknown, context: {
    machineId: string; accountId: string | null; model: string | null;
  }) => ReturnType<typeof codexQuotaObservations>;
  const rows = read(event, { machineId: 'machine', accountId: 'account', model: 'gpt-model-a' });
  assert.equal(rows[0]?.scope, 'gpt-model-a');
  assert.equal(JSON.stringify(rows).includes('identity-never-store'), false);
});

test('quota latest never invents zero and history inserts gaps without interpolation', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    for (const [observedAt, usedPercent, resetsAt] of [
      ['2026-10-01T00:00:00.000Z', 10, '2026-10-01T05:00:00.000Z'],
      ['2026-10-02T00:00:00.000Z', 30, '2026-10-02T05:00:00.000Z'],
    ] as const) store.insertQuotaObservation(makeQuotaObservation({ vendor: 'claude', machineId: store.machineId, accountId: null,
      windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt, observedAt, scope: 'all-models', source: 'statusline' }));
    const streamed: Store = { ...store,
      quotaObservations: () => { throw new Error('latest quota collected observations'); } };
    const latest = buildQuota(streamed, { vendor: 'claude' }, new Date('2026-11-14T00:00:00.000Z'));
    const row = latest.rows.find((item) => item.kind === 'observation');
    assert.equal(row?.kind === 'observation' ? row.usedPercent : null, 30);
    assert.equal(row?.kind === 'observation' ? row.resetSinceObserved : null, true);
    const history = buildQuota(store, { vendor: 'claude', since: '2026-10-01', until: '2026-10-02' });
    assert.equal(history.rows.filter((item) => item.kind === 'gap').length, 1);
    await store.close();
  });
});

test('quota aggregates unknown event types without reading raw events', async () => {
  await withTempFolder(async (folder) => {
    for (const forceWasm of [false, true]) {
      const store = await openStore({ storeOverride: path.join(folder, forceWasm ? 'wasm' : 'native'), forceWasm });
      store.insertRawEvent({ vendor: 'claude', sourceFile: 'synthetic', sourceOffset: 1, sniffedVersion: 'future',
        readerVersion: 'claude-2', eventKind: 'future-kind', becameRecord: false, envelope: '{}' });
      const wrapped: Store = { ...store, rawEvents: () => { throw new Error('rawEvents must not be read'); } };
      assert.equal(buildQuota(wrapped, {}).coverage.unknownEventTypes, 1);
      await store.close();
    }
  });
});
