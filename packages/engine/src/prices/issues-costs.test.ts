// Issues 3 to 7 of the numbered list, at the readers, the prices and the drift comparison. Every expected cost is worked
// out from the snapshot row that should price the record.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { buildDrift } from '../drift/index.js';
import { atMinute, costOf, MADE_UP_MODEL, snapshotRow, snapshotRows, usageRow } from '../issue-fixtures.js';
import { makeQuotaObservation } from '../quota/index.js';
import { scanClaude } from '../readers/claude/read.js';
import { figures, sessionFile, sessionMeta, settings, tokenCount, turnContext, usageRecord, writeSession, type LoggedLine } from '../readers/codex/fixtures/growth.js';
import { scanCodex } from '../readers/codex/read.js';
import { openDatabase } from '../store/database.js';
import { openStore, type Store, type StoreRecord } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';
import { priceRecord } from './index.js';

const DAY = '2026-11-14';
const tierNameOf = (row: StoreRecord | undefined): unknown => (row as unknown as { tierName?: unknown } | undefined)?.tierName ?? null;

// ---------------------------------------------------------------------------------------------------------------- IS3

interface FastLine { id: string; usage: Record<string, unknown> }

async function claudeRows(lines: FastLine[]): Promise<StoreRecord[]> {
  let rows: StoreRecord[] = [];
  await withTempFolder(async (root) => {
    const folder = path.join(root, 'claude', 'projects', 'project-fast');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'session-fast.jsonl'), lines.map(({ id, usage }, index) => `${JSON.stringify({
      type: 'assistant', uuid: `uuid-${id}`, sessionId: 'session-fast', requestId: `request-${id}`, timestamp: atMinute(DAY, index), version: '2.1.319',
      message: { id: `message-${id}`, role: 'assistant', model: 'claude-opus-4-8', content: [], usage: { input_tokens: 1000, output_tokens: 200, ...usage } } })}\n`).join(''));
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      await scanClaude(store, { HOME: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude') });
      rows = store.records();
    } finally { await store.close(); }
  });
  return rows;
}
const byMessage = (rows: StoreRecord[], id: string): StoreRecord[] => rows.filter((row) => row.id.startsWith(`claude:message-${id}:`));

test('IS3: usage logged with speed fast is stored as fast and priced by the fast row, whatever service_tier says', async () => {
  const rows = await claudeRows([
    { id: 'both', usage: { service_tier: 'standard', speed: 'fast' } }, { id: 'alone', usage: { speed: 'fast' } },
    { id: 'iteration', usage: { service_tier: 'standard', speed: 'standard', iterations: [
      { type: 'message', input_tokens: 1000, output_tokens: 200, service_tier: 'standard', speed: 'fast' },
      { type: 'message', input_tokens: 1000, output_tokens: 200 }] } },
    { id: 'message', usage: { service_tier: 'standard', speed: 'fast', iterations: [
      { type: 'message', input_tokens: 1000, output_tokens: 200, speed: 'standard' }, { type: 'message', input_tokens: 1000, output_tokens: 200 }] } },
  ]);
  const cost = (tier: string): number | null => costOf(snapshotRow('claude-opus-4-8', tier), { input: 1000, output: 200 });
  assert.notEqual(cost('fast'), cost('standard'));
  const got = Object.fromEntries(['both', 'alone', 'iteration', 'message'].map((id) =>
    [id, byMessage(rows, id).sort((left, right) => left.id.localeCompare(right.id)).map((row) => [row.tier, priceRecord(row).microUnits])]));
  assert.deepEqual(got, {
    both: [['fast', cost('fast')]], alone: [['fast', cost('fast')]],
    iteration: [['fast', cost('fast')], ['standard', cost('standard')]], message: [['standard', cost('standard')], ['fast', cost('fast')]],
  });
});

test('IS3: without a speed of fast the tier is what service_tier says', async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['absent', { service_tier: 'standard' }, 'standard'], ['null', { service_tier: 'standard', speed: null }, 'standard'],
    ['standard', { service_tier: 'standard', speed: 'standard' }, 'standard'], ['batch', { service_tier: 'batch', speed: 'standard' }, 'batch'],
    ['batch-null', { service_tier: 'batch', speed: null }, 'batch'], ['neither', {}, 'standard'],
  ];
  const rows = await claudeRows(cases.map(([id, usage]) => ({ id, usage })));
  assert.deepEqual(Object.fromEntries(cases.map(([id]) => [id, byMessage(rows, id)[0]?.tier])), Object.fromEntries(cases.map(([id, , tier]) => [id, tier])));
});

// ---------------------------------------------------------------------------------------------------------------- IS4

const cachePrices = ['cacheWrite5m', 'cacheWrite1h', 'cacheRead'] as const;
const cachedFast = (model: string): StoreRecord => usageRow({ id: `fast-${model}`, vendor: 'claude', at: atMinute(DAY, 1), model, tier: 'fast',
  inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWrite5mTokens: 700, cacheWrite1hTokens: 300 });

for (const model of ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-5-6']) {
  test(`IS4: the fast row of ${model} has its three cache prices, and cached fast usage on it has a cost`, () => {
    const row = snapshotRow(model, 'fast');
    assert.ok(row, `the snapshot has no fast row for ${model}`);
    assert.deepEqual(cachePrices.filter((name) => !(Number(row.unitPrices[name]) > 0)), [], 'cache prices without a figure');
    const cost = costOf(row, { input: 1000, output: 200, cacheRead: 5000, cacheWrite5m: 700, cacheWrite1h: 300 });
    assert.deepEqual([priceRecord(cachedFast(model)).priced, priceRecord(cachedFast(model)).microUnits], [true, cost]);
  });
}

test('IS4: the fast row of claude-opus-4-8, no longer on the page, keeps empty cache prices, and only cached usage on it is unpriced', () => {
  const row = snapshotRow('claude-opus-4-8', 'fast');
  assert.ok(row);
  assert.deepEqual(cachePrices.map((name) => row.unitPrices[name]), [null, null, null]);
  assert.equal(priceRecord(cachedFast('claude-opus-4-8')).priced, false);
  const plain = { ...cachedFast('claude-opus-4-8'), cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 };
  assert.equal(priceRecord(plain).microUnits, costOf(row, { input: 1000, output: 200 }));
});

// ---------------------------------------------------------------------------------------------------------------- IS5

// One Codex limit that rises by 10 percent for each model of each week given: a share is worked out from the pairs of
// readings that hold one model alone.
async function driftOf(weeks: Array<[string, Record<string, number>]>): Promise<{ shift: number | undefined; cause: string | undefined; flagged: boolean | undefined }> {
  let row: ReturnType<typeof buildDrift>['rows'][number] | undefined;
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    try {
      for (const [day, models] of weeks) {
        const read = (minute: number, usedPercent: number): void => { store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId: 'account-drift',
          windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt: `${day}T20:00:00.000Z`, observedAt: atMinute(day, minute), scope: 'all-models', source: 'rollout' })); };
        read(0, 10);
        for (const [index, [model, inputTokens]] of Object.entries(models).entries()) {
          store.insertRecord(usageRow({ id: `${day}-${model}`, vendor: 'codex', machineId: store.machineId, accountId: 'account-drift', at: atMinute(day, index * 10 + 5), model, inputTokens }));
          read(index * 10 + 9, 20 + index * 10);
        }
      }
      row = buildDrift(store, {}, new Date('2026-10-30T12:00:00.000Z')).rows[0];
    } finally { await store.close(); }
  });
  return { shift: row?.modelMixShiftPoints, cause: row?.cause, flagged: row?.flagged };
}
// The largest change, in points, of any model's share between the weeks before and the last one, each model weighed.
function largestShift(weeks: Array<[string, Record<string, number>]>, weight: (model: string) => number): number {
  const shares = (part: Array<[string, Record<string, number>]>): Map<string, number> => {
    const sums = new Map<string, number>();
    for (const [, models] of part) for (const [model, tokens] of Object.entries(models)) sums.set(model, (sums.get(model) ?? 0) + tokens * weight(model));
    const total = [...sums.values()].reduce((sum, value) => sum + value, 0);
    return new Map([...sums].map(([model, value]) => [model, value / total * 100]));
  };
  const before = shares(weeks.slice(0, -1)); const after = shares(weeks.slice(-1));
  return Math.max(...[...new Set([...before.keys(), ...after.keys()])].map((model) => Math.abs((after.get(model) ?? 0) - (before.get(model) ?? 0))));
}

test('IS5: a model without a price that takes half of this week is the model mix that drift names', async () => {
  const weeks: Array<[string, Record<string, number>]> = [['2026-10-12', { 'gpt-6-sol': 1000 }], ['2026-10-19', { 'gpt-6-sol': 1000 }],
    ['2026-10-26', { 'gpt-6-sol': 3000, [MADE_UP_MODEL]: 3000 }]];
  assert.deepEqual(await driftOf(weeks), { shift: 50, cause: 'modelMix', flagged: true });
});

test('IS5: with an unpriced model in any week compared, every share is worked out from tokens', async () => {
  const cases: Record<string, Array<[string, Record<string, number>]>> = {
    'in an earlier week': [['2026-10-12', { 'gpt-6-sol': 3000, 'gpt-6-astra': 1000, [MADE_UP_MODEL]: 1000 }], ['2026-10-19', { 'gpt-6-sol': 3000, 'gpt-6-astra': 1000 }],
      ['2026-10-26', { 'gpt-6-sol': 2000, 'gpt-6-astra': 6000 }]],
    'in the last week': [['2026-10-12', { 'gpt-6-sol': 3000, 'gpt-6-astra': 1000 }], ['2026-10-19', { 'gpt-6-sol': 3000, 'gpt-6-astra': 1000 }],
      ['2026-10-26', { 'gpt-6-sol': 2000, 'gpt-6-astra': 5000, [MADE_UP_MODEL]: 1000 }]],
  };
  const got: Record<string, string> = {}; const wanted: Record<string, string> = {};
  for (const [name, weeks] of Object.entries(cases)) {
    got[name] = String((await driftOf(weeks)).shift?.toFixed(6));
    wanted[name] = largestShift(weeks, () => 1).toFixed(6);
  }
  assert.deepEqual(got, wanted);
});

test('IS5: with every model priced, the shares are worked out from costs, as before', async () => {
  const weeks: Array<[string, Record<string, number>]> = [['2026-10-12', { 'gpt-6-sol': 3000, 'gpt-6-astra': 1000 }], ['2026-10-19', { 'gpt-6-sol': 3000, 'gpt-6-astra': 1000 }],
    ['2026-10-26', { 'gpt-6-sol': 2000, 'gpt-6-astra': 6000 }]];
  const byCost = largestShift(weeks, (model) => Number(snapshotRow(model, 'standard')?.unitPrices.input));
  assert.ok(Math.abs(byCost - largestShift(weeks, () => 1)) > 1, 'the two ways give one figure here, so the case shows nothing');
  // Each record's cost is rounded to a whole micro-USD, so the shares agree to about a hundredth of a point.
  assert.ok(Math.abs(Number((await driftOf(weeks)).shift) - byCost) < 0.05);
});

// ---------------------------------------------------------------------------------------------------------------- IS6

async function withCodex(files: Record<string, LoggedLine[]>, check: (store: Store) => void | Promise<void>, databaseTiers: Record<string, string> = {}): Promise<void> {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    for (const [name, lines] of Object.entries(files)) await writeSession(sessionFile(codexHome, name), lines);
    if (Object.keys(databaseTiers).length > 0) {
      const logs = await openDatabase({ file: path.join(codexHome, 'logs_2.sqlite'), readonly: false });
      logs.exec('CREATE TABLE logs (thread_id TEXT, service_tier TEXT)');
      for (const [session, tier] of Object.entries(databaseTiers)) logs.run('INSERT INTO logs(thread_id, service_tier) VALUES (?, ?)', [session, tier]);
      await logs.close();
    }
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try { await scanCodex(store, { HOME: root, CODEX_HOME: codexHome }); await check(store); } finally { await store.close(); }
  });
}
const cwd = '/synthetic/project-issues';
const opened = (session: string, model: string): LoggedLine[] => [sessionMeta(0, { session, cwd, version: '0.166.0' }), turnContext(1, model, cwd)];

test('IS6: tokens written to the cache are counted once and priced at the 30-minute write price', async () => {
  const model = 'gpt-6-sol';
  const usage = figures(3500, 0, 500, 100, 10);
  const more = figures(4000, 1000, 800, 50, 5);
  await withCodex({
    records: [...opened('session-writes', model), usageRecord(2, 'response-w1', usage, 'session-writes'), usageRecord(3, 'response-w2', more, 'session-writes')],
    totals: [...opened('session-write-totals', model), tokenCount(2, { total: usage, last: usage })],
  }, (store) => {
    const rows = store.records();
    const row = snapshotRow(model, 'standard', 3500);
    const first = costOf(row, { input: 3000, output: 100, cacheWrite30m: 500 });
    assert.ok(first !== null && Number(row?.unitPrices.cacheWrite30m) > 0, 'the snapshot has no 30-minute write price for the model');
    const seen = (id: string): unknown[] => rows.filter((item) => item.id.startsWith(id)).map((item) => [
      item.inputTokens, item.cacheReadTokens, item.cacheWrite5mTokens + item.cacheWrite1hTokens, item.outputTokens, priceRecord(item).microUnits]);
    assert.deepEqual({ first: seen('codex:response:response-w1'), second: seen('codex:response:response-w2'), total: seen('codex:delta:') }, {
      first: [[3000, 0, 500, 100, first]], second: [[2200, 1000, 800, 50, costOf(row, { input: 2200, cacheRead: 1000, output: 50, cacheWrite30m: 800 })]],
      total: [[3000, 0, 500, 100, first]],
    });
  });
});

test('IS6: a prompt that is over the size limit only when its cache writes are counted twice is priced as the smaller one', async () => {
  const model = 'gpt-6-sol';
  const limit = snapshotRows.find((row) => row.model === model && row.tier === 'standard' && row.condition?.promptTokensAtMost !== undefined)?.condition?.promptTokensAtMost;
  assert.ok(limit, 'the model has no size limit in the snapshot');
  const input = limit - 1000;
  await withCodex({ large: [...opened('session-large', model), usageRecord(2, 'response-large', figures(input, 0, 5000, 100, 0), 'session-large')] }, (store) => {
    const parts = { input: input - 5000, cacheWrite30m: 5000, output: 100 };
    const small = costOf(snapshotRow(model, 'standard', input), parts);
    assert.notEqual(small, costOf(snapshotRow(model, 'standard', limit + 1), parts));
    assert.deepEqual(store.records().map((row) => priceRecord(row).microUnits), [small]);
  });
});

test('IS6: cache writes larger than the input leave ordinary input at 0, and each part is priced as logged', async () => {
  const model = 'gpt-6-sol';
  await withCodex({ odd: [...opened('session-odd', model), usageRecord(2, 'response-odd', figures(400, 100, 900, 20, 0), 'session-odd')] }, (store) => {
    const cost = costOf(snapshotRow(model, 'standard'), { cacheRead: 100, cacheWrite30m: 900, output: 20 });
    assert.deepEqual(store.records().map((row) => [row.inputTokens, row.cacheReadTokens, row.cacheWrite5mTokens + row.cacheWrite1hTokens, priceRecord(row).microUnits]), [[0, 100, 900, cost]]);
  });
});

test('IS6: a model whose row has no 30-minute write price keeps usage with cache writes unpriced', async () => {
  assert.equal(snapshotRow('gpt-5', 'standard')?.unitPrices.cacheWrite30m ?? null, null);
  await withCodex({ none: [...opened('session-none', 'gpt-5'), usageRecord(2, 'response-none', figures(1000, 0, 100, 20, 0), 'session-none')] }, (store) => {
    assert.deepEqual(store.records().map((row) => priceRecord(row).priced), [false]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS7

// A model that has a row of its own for each of the tiers.
const tierModel = snapshotRows.find((row) => ['standard', 'fast', 'flex', 'ultrafast'].every((tier) => snapshotRow(row.model, tier)))?.model;
// Each word a Codex log can hold: the tier it is stored as, the word kept beside it, and the snapshot row that prices it.
const tierWords: Array<[string, string, string | null, string | null]> = [
  ['standard', 'standard', null, 'standard'], ['default', 'standard', null, 'standard'], ['fast', 'fast', null, 'fast'], ['priority', 'fast', null, 'fast'],
  ['batch', 'batch', null, 'batch'], ['flex', 'standard', 'flex', 'flex'], ['ultrafast', 'standard', 'ultrafast', 'ultrafast'], ['made-up-tier', 'standard', 'made-up-tier', null],
];

test('IS7: the snapshot has rows of their own for the tiers flex and ultrafast', () => {
  const found = ['flex', 'ultrafast'].map((tier) => [tier, snapshotRows.filter((row) => row.tier === tier && Number(row.unitPrices.input) > 0 && Number(row.unitPrices.output) > 0).length > 0]);
  assert.deepEqual(found, [['flex', true], ['ultrafast', true]]);
});

for (const place of ['a settings line', 'the log database'] as const) {
  test(`IS7: each tier word read from ${place} is stored and priced as its own tier, and an unknown word is kept and unpriced`, async () => {
    const model = tierModel ?? 'gpt-6-sol';
    const words = [...tierWords, ['', 'standard', null, 'standard'] as (typeof tierWords)[number]];
    const name = (word: string): string => word || 'none';
    const files = Object.fromEntries(words.map(([word]) => [name(word), [...opened(`session-${name(word)}`, model),
      ...(place === 'a settings line' && word ? [settings(2, model, word)] : []), usageRecord(3, `response-${name(word)}`, figures(1000, 200, 0, 100, 0), `session-${name(word)}`)]]));
    await withCodex(files, (store) => {
      const rows = new Map(store.records().map((row) => [row.id, row]));
      const got = Object.fromEntries(words.map(([word]) => {
        const row = rows.get(`codex:response:response-${name(word)}`);
        return [name(word), [row?.tier, tierNameOf(row), row && priceRecord(row).microUnits]];
      }));
      const wanted = Object.fromEntries(words.map(([word, tier, kept, priced]) => [name(word), [tier, kept,
        priced === null ? null : costOf(snapshotRow(model, priced), { input: 800, cacheRead: 200, output: 100 })]]));
      assert.deepEqual(got, wanted);
      assert.ok(tierModel, 'no model has rows for standard, fast, flex and ultrafast');
    }, place === 'the log database' ? Object.fromEntries(words.filter(([word]) => word).map(([word]) => [`session-${name(word)}`, word])) : {});
  });
}

test('IS7: a tier without a cache write price of its own leaves usage that needs one unpriced', () => {
  const rows = snapshotRows.filter((row) => ['flex', 'ultrafast'].includes(row.tier));
  assert.ok(rows.length > 0, 'the snapshot has no row for flex or ultrafast');
  const wrong = rows.filter((row) => {
    const prompt = (row.condition?.promptTokensOver ?? 0) + 2000;
    const record = { ...usageRow({ id: `tier-${row.model}-${row.tier}`, vendor: 'codex', at: atMinute(DAY, 2), model: row.model, inputTokens: prompt - 500, cacheWrite5mTokens: 500 }), tierName: row.tier };
    return priceRecord(record as StoreRecord).microUnits !== costOf(row, { input: prompt - 500, cacheWrite30m: 500 });
  });
  assert.deepEqual(wrong.map((row) => `${row.model} ${row.tier}`), []);
});
