// Issues 1, 2 and 7 of the numbered list in what a person or a script reads: a row that holds usage without a price shows
// the part that has one, marked, and names what is left out. Costs are worked out from the shipped snapshot's rows.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { atMinute, costOf, MADE_UP_MODEL, snapshotRow, usageRow } from '../../engine/src/issue-fixtures.js';
import { buildReport } from '../../engine/src/report.js';
import type { Store, StoreRecord } from '../../engine/src/store/index.js';
import { MACHINE, withHome, type Home } from './issues-home.js';
import { fill, words } from './issue-words.js';

interface Money { currency: string; microUnits: number }
interface Row { key: string; priced: boolean; apiEquivalent: Money | null; missCost: Money | null; pricedPart?: Money | null; unpriced?: Array<{ model: string; tokens: number }> }
interface Receipt { total: { microUnits: number | null; pricedPart?: Money | null }; unpriced?: Row['unpriced'] }

const [MIXED, PRICED, UNPRICED] = ['2026-11-14', '2026-11-15', '2026-11-16'];
const parts = { input: 1000, output: 200, cacheRead: 300 };
const cost = costOf(snapshotRow('gpt-5', 'standard'), parts)!;
const usd = (microUnits: number): Money => ({ currency: 'USD', microUnits });
const shown = (microUnits: number): string => `$${(microUnits / 1_000_000).toFixed(6)}`;
const known = (id: string, day: string): StoreRecord => usageRow({ id: `codex:response:${id}`, vendor: 'codex', at: atMinute(day, 1), machineId: MACHINE, inputTokens: parts.input, outputTokens: parts.output, cacheReadTokens: parts.cacheRead });
// 1,234 tokens: reasoning stands inside output, so it is not counted a second time.
const unknown = (id: string, day: string): StoreRecord => usageRow({ id: `codex:response:${id}`, vendor: 'codex', at: atMinute(day, 2), machineId: MACHINE, model: MADE_UP_MODEL,
  inputTokens: 1000, outputTokens: 200, cacheReadTokens: 30, cacheWrite5mTokens: 4, reasoningTokens: 50 });
const LEFT_OUT = [{ model: MADE_UP_MODEL, tokens: 1234 }];

const plant = (home: Home): Promise<void> => home.withStore((store) => {
  for (const row of [known('one', MIXED), unknown('two', MIXED), known('three', PRICED), unknown('four', UNPRICED)]) store.upsertRecord(row);
});
const costsOf = (row: Row | undefined): unknown => row && ({ key: row.key, priced: row.priced, apiEquivalent: row.apiEquivalent, missCost: row.missCost, pricedPart: row.pricedPart, unpriced: row.unpriced });
const wantedRows = (miss: Row['missCost'] | undefined): unknown[] => [
  { key: MIXED, priced: false, apiEquivalent: null, missCost: null, pricedPart: usd(cost), unpriced: LEFT_OUT },
  { key: PRICED, priced: true, apiEquivalent: usd(cost), missCost: miss, pricedPart: usd(cost), unpriced: [] },
  { key: UNPRICED, priced: false, apiEquivalent: null, missCost: null, pricedPart: null, unpriced: LEFT_OUT },
];
const report = (home: Home, ...args: string[]): string => {
  const result = home.run(['report', '--no-scan', '--tz', 'UTC', ...args]);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

test('IS1: report --json gives each row its priced part and names what has no price, and a period of several models as well', async () => {
  await withHome(async (home) => {
    await plant(home);
    const days = JSON.parse(report(home, '--json')) as { rows: Row[] };
    const month = JSON.parse(report(home, '--json', '--by', 'month')) as { rows: Row[] };
    assert.deepEqual({ days: days.rows.map(costsOf), month: month.rows.map(costsOf) }, {
      days: wantedRows(days.rows[1]?.missCost),
      month: [{ key: '2026-11', priced: false, apiEquivalent: null, missCost: null, pricedPart: usd(cost * 2), unpriced: [{ model: MADE_UP_MODEL, tokens: 2468 }] }],
    });
  });
});

test('IS1: the report table marks a cost that leaves usage out, and one line under it names the model and its tokens', async () => {
  await withHome(async (home) => {
    await plant(home);
    const lines = report(home).split('\n');
    const last = (key: string): string | undefined => lines.find((line) => line.startsWith(key))?.trim().split(/\s{2,}/).at(-1);
    assert.deepEqual({
      costs: [MIXED, PRICED, UNPRICED].map((day) => last(day)?.replace(' +', '+')),
      named: lines.filter((line) => line.replaceAll('2,468', '2468') === fill(words.reportUnpriced, { model: MADE_UP_MODEL, tokens: 2468 })).length,
    }, { costs: [`${shown(cost)}+`, shown(cost), '-'], named: 1 });
  });
});

test('IS1: a report where every model has a price shows no mark and names no model', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => { store.upsertRecord(known('one', MIXED)); });
    const text = report(home);
    assert.ok(text.includes(shown(cost)));
    assert.doesNotMatch(text, /\d\s?\+|without a price/);
  });
});

test('IS2: CSV and NDJSON carry the priced part and the models without a price', async () => {
  await withHome(async (home) => {
    await plant(home);
    const [header = '', ...rows] = report(home, '--csv').trim().split(/\r?\n/);
    const rowsOut = report(home, '--ndjson').trim().split('\n').map((line) => JSON.parse(line) as Row);
    assert.deepEqual({
      columns: header.split(',').slice(-2),
      named: rows.map((row) => row.includes(MADE_UP_MODEL) && row.includes('1234')),
      parts: rows.map((row) => row.split(',')[header.split(',').indexOf('pricedPartMicroUnits')]),
      ndjson: rowsOut.map(costsOf),
    }, { columns: ['pricedPartMicroUnits', 'unpriced'], named: [true, false, true], parts: [String(cost), String(cost), '-'], ndjson: wantedRows(rowsOut[1]?.missCost) });
  });
});

test('IS2: the HTML report marks a cost that leaves usage out and names the model and its tokens', async () => {
  await withHome(async (home) => {
    await plant(home);
    const result = home.run(['export', '--format', 'html', '--tz', 'UTC']);
    assert.equal(result.status, 0, result.stderr);
    const text = result.stdout.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replaceAll('&#43;', '+').replaceAll('&plus;', '+');
    assert.deepEqual({ marked: /\d\.\d{6}\s*\+/.test(text), named: text.includes(MADE_UP_MODEL), tokens: /\b(1,?234|2,?468)\b/.test(text) }, { marked: true, named: true, tokens: true });
  });
});

test('IS1: a report receipt gives the priced part of its total and names what has no price, in text and in JSON', async () => {
  await withHome(async (home) => {
    await plant(home);
    const { receiptId } = JSON.parse(report(home, '--json')) as { receiptId: string };
    const text = home.run(['receipt', receiptId]).stdout;
    const receipt = home.json<Receipt>(['receipt', receiptId, '--json']);
    assert.deepEqual({ total: receipt.total.microUnits, part: receipt.total.pricedPart, unpriced: receipt.unpriced,
      line: text.split('\n').some((line) => line.startsWith('Total: ') && line.replace(' +', '+').includes(`${shown(cost * 2)}+`)),
      named: text.includes(MADE_UP_MODEL) && /2,?468/.test(text) },
    { total: null, part: usd(cost * 2), unpriced: [{ model: MADE_UP_MODEL, tokens: 2468 }], line: true, named: true });
  });
});

// Cursor's own billed figures stand in their own column. They stay out of the API-equivalent cost and are not named as
// usage without a price; the mark tells that the row's cost is not the whole of it.
const billed = (store: Store): void => {
  store.database.run(`INSERT INTO cursorBilledUsage (eventDigest, at, kind, model, maxModeBoolean, cacheWriteTokens, inputTokens, cacheReadTokens, outputTokens, totalTokens, billedAmount, free)
    VALUES ('digest-billed', ?, 'Included', 'composer-made-up', 0, 5, 10, 20, 7, 42, '0.10', 0)`, [atMinute(MIXED, 5)]);
};
test('IS1: imported Cursor billing beside usage without a price keeps the priced part, in both ways of making a report', async () => {
  await withHome(async (home) => {
    await plant(home);
    const built = await home.withStore((store) => {
      billed(store);
      return buildReport(store, { by: 'day', tree: false, timeZone: 'UTC' }).rows as unknown as Array<Row & { cursorBilled?: { amount: string } }>;
    });
    const printed = (JSON.parse(report(home, '--json')) as { rows: typeof built }).rows;
    const wanted = { key: MIXED, priced: false, apiEquivalent: null, missCost: null, pricedPart: usd(cost), unpriced: LEFT_OUT, billed: '0.10' };
    assert.deepEqual([built[0], printed[0]].map((row) => ({ ...(costsOf(row) as object), billed: row?.cursorBilled?.amount })), [wanted, wanted]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS7

// The words of tiers that the column of standard, fast and batch cannot say; the last is one that no price page names.
const tierWords = { flex: 'flex', ultrafast: 'ultrafast', named: 'turbo' };
const plantTiers = (home: Home): Promise<void> => home.withStore((store) => {
  for (const [name, word] of Object.entries(tierWords)) {
    store.upsertRecord(known(name, name === 'named' ? MIXED : PRICED));
    // The column is there at this schema; the word is written past any function that does not know it yet.
    store.database.run('UPDATE records SET tierName = ? WHERE id = ?', [word, `codex:response:${name}`]);
  }
  store.upsertRecord(known('plain', PRICED));
});
const tierFields = (rows: Array<Record<string, unknown>>): Record<string, unknown> => Object.fromEntries(rows.map((row) => [String(row.id), [row.tier, row.tierName || null]]));
const wantedTiers = Object.fromEntries([...Object.entries(tierWords), ['plain', null]].map(([name, word]) => [`codex:response:${name}`, ['standard', word]]));

for (const format of ['json', 'csv', 'ndjson'] as const) {
  test(`IS7: export --all in ${format} carries the word of each tier that is not standard, fast or batch, and an import keeps it`, async () => {
    await withHome(async (home) => {
      await plantTiers(home);
      const out = home.run(['export', '--all', '--format', format]);
      assert.equal(out.status, 0, out.stderr);
      const file = path.join(home.root, `export.${format}`); const other = path.join(home.root, 'other-store');
      await writeFile(file, out.stdout);
      const imported = home.run(['import', file, '--store', other, '--json']);
      const again = home.run(['export', '--all', '--format', 'json', '--store', other]);
      const rows = again.status === 0 ? (JSON.parse(again.stdout) as { records: Array<Record<string, unknown>> }).records : [];
      assert.deepEqual({ carried: out.stdout.includes('tierName') && out.stdout.includes(tierWords.named), status: imported.status, rows: tierFields(rows) },
        { carried: true, status: 0, rows: wantedTiers }, imported.stderr);
    });
  });
}

test('IS7: an export of 0.1.0, which has no field for the word of a tier, still imports in every format', async () => {
  await withHome(async (home) => {
    const { ...row } = known('old', MIXED) as unknown as Record<string, unknown>;
    // The columns of a 0.1.0 export, in its order.
    const columns = ['id', 'vendor', 'machineId', 'accountId', 'sessionId', 'parentSessionId', 'projectKey', 'model', 'tier', 'inputTokens', 'outputTokens', 'cacheReadTokens',
      'cacheWrite5mTokens', 'cacheWrite1hTokens', 'reasoningTokens', 'at', 'localDay', 'readerVersion', 'sourceFile', 'sourceOffset'];
    assert.deepEqual(Object.keys(row).sort(), [...columns].sort());
    const texts = {
      json: JSON.stringify({ schema: 'aiplanaudit.export.v1', meta: { schemaVersion: 6, machineId: MACHINE }, records: [row] }),
      ndjson: `${JSON.stringify(row)}\n`, csv: `${columns.join(',')}\r\n${columns.map((column) => String(row[column] ?? '')).join(',')}\r\n`,
    };
    const got: Record<string, unknown> = {};
    for (const [format, text] of Object.entries(texts)) {
      const file = path.join(home.root, `old.${format}`); const store = path.join(home.root, `store-${format}`);
      await writeFile(file, text);
      const imported = home.run(['import', file, '--store', store, '--json']);
      const listed = home.json<{ rows: Row[] }>(['report', '--no-scan', '--json', '--tz', 'UTC', '--store', store]);
      got[format] = [imported.status, listed.rows?.map((item) => item.apiEquivalent?.microUnits)];
    }
    assert.deepEqual(got, { json: [0, [cost]], ndjson: [0, [cost]], csv: [0, [cost]] });
  });
});

test('IS7: the report prices usage of an unknown tier as nothing and names its model', async () => {
  await withHome(async (home) => {
    await plantTiers(home);
    const { rows } = JSON.parse(report(home, '--json')) as { rows: Row[] };
    assert.deepEqual(costsOf(rows[0]), { key: MIXED, priced: false, apiEquivalent: null, missCost: null, pricedPart: null, unpriced: [{ model: 'gpt-5', tokens: 1500 }] });
  });
});
