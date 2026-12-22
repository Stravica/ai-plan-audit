// SC8 (a grown Codex file reads as one scan of the finished file), SC8b (a running total logged twice counts once),
// SC9 (a store an earlier build made wrong is put right) and SC10 (nothing else moves), at the reader.
// Every test compares what a store holds, read through the store's own functions. How the reader finds its state is
// not asserted anywhere.
import assert from 'node:assert/strict';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { buildReport } from '../../report.js';
import { openDatabase } from '../../store/database.js';
import { hashValue, type Store, type StoreRecord } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import {
  figures, fileText, growSession, limit, lineOffsets, message, minute, openMachineStore, plantWrongStore, responseId, sessionFile,
  sessionMeta, settings, storedReading, storedRecord, tokenCount, tokensOf, totalId, turnContext, usageRecord, wrongFiles,
  writeSession, type LoggedLine, type WrongFile,
} from './fixtures/growth.js';
import { scanCodex } from './read.js';

type Row = Record<string, unknown>;
interface Held { records: Row[]; readings: Row[]; rawEvents: Row[]; cursor: Row[] }

const rowsOf = (values: readonly object[]): Row[] => values.map((value) => ({ ...value }));

// Everything the store holds of the Codex files, in every field.
const held = (store: Store, files: string[]): Held => ({
  records: rowsOf(store.records()),
  readings: rowsOf(store.quotaObservations()),
  rawEvents: rowsOf(store.rawEvents()),
  cursor: files.flatMap((file) => { const cursor = store.getCursor(hashValue(file)); return cursor ? [{ ...cursor }] : []; }),
});

const keys: Record<keyof Held, (row: Row) => string> = {
  records: (row) => String(row.id), readings: (row) => String(row.quotaObservationId),
  rawEvents: (row) => `${String(row.sourceFile).slice(0, 8)}@${String(row.sourceOffset)}`, cursor: (row) => String(row.sourceFile).slice(0, 8),
};

// Every row that is missing, extra or different, with its fields: a whole list, so one difference never hides another.
function differences(part: keyof Held, got: Row[], wanted: Row[], leaveOut: string[] = []): string[] {
  const key = keys[part];
  const byKey = (rows: Row[]): Map<string, Row> => new Map(rows.map((row) => [key(row), row]));
  const left = byKey(got); const right = byKey(wanted);
  const found: string[] = [];
  for (const [id, row] of right) {
    const other = left.get(id);
    if (!other) { found.push(`${part} ${id}: missing`); continue; }
    for (const field of new Set([...Object.keys(row), ...Object.keys(other)])) {
      if (leaveOut.includes(field) || Object.is(row[field], other[field])) continue;
      found.push(`${part} ${id}.${field}: ${JSON.stringify(other[field])}, wanted ${JSON.stringify(row[field])}`);
    }
  }
  for (const [id, row] of left) if (!right.has(id)) found.push(`${part} ${id}: not wanted (${part === 'readings' ? `account ${JSON.stringify(row.accountId)}, scope ${String(row.scope)}` : 'extra'})`);
  return found;
}

const allDifferences = (got: Held, wanted: Held): string[] =>
  (Object.keys(keys) as Array<keyof Held>).flatMap((part) => differences(part, got[part], wanted[part]));

async function writeTiers(codexHome: string, sessions: string[]): Promise<void> {
  await mkdir(codexHome, { recursive: true });
  const logs = await openDatabase({ file: path.join(codexHome, 'logs_2.sqlite'), readonly: false });
  logs.exec('CREATE TABLE IF NOT EXISTS logs (thread_id TEXT, service_tier TEXT)');
  logs.run('DELETE FROM logs');
  for (const session of sessions) logs.run('INSERT INTO logs(thread_id, service_tier) VALUES (?, ?)', [session, 'priority']);
  await logs.close();
}

interface World { root: string; codexHome: string; store: Store; scan(store?: Store): ReturnType<typeof scanCodex>; clean(): Promise<Store> }

// One Codex home, one store under test, and clean stores with the same machine id.
async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const open: Store[] = [];
    const openNext = async (): Promise<Store> => {
      const store = await openMachineStore(path.join(root, `store-${open.length}`));
      open.push(store);
      return store;
    };
    const store = await openNext();
    const scan = (target = store) => scanCodex(target, { CODEX_HOME: codexHome });
    try {
      await run({ root, codexHome, store, scan, clean: async () => { const clean = await openNext(); await scan(clean); return clean; } });
    } finally { for (const each of open) await each.close(); }
  });
}

// ---------------------------------------------------------------------------------------------------------------- SC8

// The helper of SC8: the file is written up to each stop in turn and scanned there, then the finished file is scanned
// once into an empty store on the same path. A stop is a number of lines; a stop given twice is a scan with nothing new.
async function growthDifferences(lines: LoggedLine[], stops: number[], prioritySession?: string): Promise<string[]> {
  let found: string[] = [];
  await withWorld(async ({ codexHome, store, scan, clean }) => {
    const file = sessionFile(codexHome, 'growth');
    if (prioritySession) await writeTiers(codexHome, [prioritySession]);
    let written = 0;
    for (const stop of [...stops, lines.length]) {
      if (written === 0) await writeSession(file, lines.slice(0, stop));
      else if (stop > written) await growSession(file, lines.slice(written, stop));
      written = stop;
      await scan();
    }
    const whole = held(await clean(), [file]);
    assert.equal(whole.rawEvents.length, lines.length, 'the clean scan read every line');
    assert.ok(whole.records.length > 0, 'the clean scan stored records');
    found = allDifferences(held(store, [file]), whole);
  });
  return found;
}

// Each cut after the first session_meta line (line 0 in every file here), the end of the file included.
const everyCut = (lines: LoggedLine[]): number[][] => lines.map((_, index) => [index + 1]);

async function atEachStop(lines: LoggedLine[], runs: number[][], prioritySession?: string): Promise<string[]> {
  const found: string[] = [];
  for (const stops of runs) {
    found.push(...(await growthDifferences(lines, stops, prioritySession)).map((text) => `scanned after line ${stops.join(', ')}: ${text}`));
  }
  return found;
}

const RESET = 1_794_660_000;
const cwd = '/synthetic/project-growth';
const meta = (session: string, version = '0.166.0'): LoggedLine =>
  sessionMeta(0, { session, cwd, account: 'account-growth', parent: 'session-growth-parent', version });

const perResponseLines: LoggedLine[] = [
  meta('session-growth'),
  turnContext(1, 'gpt-5', cwd),
  settings(2, 'gpt-5', 'priority'),
  message(3),
  usageRecord(4, 'response-g1', figures(1000, 200, 0, 100, 10), 'session-growth'),
  tokenCount(5, { limits: [limit(10, 300, RESET), limit(2, 10_080, RESET)] }),
  usageRecord(6, 'response-g2', figures(1500, 500, 100, 120, 30), 'session-growth'),
  tokenCount(7, { limits: [limit(12, 300, RESET), limit(3, 10_080)] }),
  turnContext(8, 'gpt-6-sol', `${cwd}/part`),
  usageRecord(9, 'response-g3', figures(700, 300, 0, 80, 20), 'session-growth'),
  settings(10, 'gpt-6-sol', 'standard'),
  usageRecord(11, 'response-g4', figures(900, 100, 0, 60, 5), 'session-growth'),
  tokenCount(12, { limits: [limit(15, 300, RESET)] }),
];

const totals = [figures(400, 100, 0, 30, 3), figures(650, 150, 0, 45, 5), figures(900, 250, 50, 60, 9), figures(1200, 300, 50, 90, 12)];
const turns = [figures(400, 100, 0, 30, 3), figures(250, 50, 0, 15, 2), figures(250, 100, 50, 15, 4), figures(300, 50, 0, 30, 3)];
// The third total is below the second; the fourth is counted from the third.
const fallingTotals = [figures(400, 100, 0, 30, 3), figures(650, 150, 0, 45, 5), figures(100, 20, 0, 10, 1), figures(300, 60, 0, 25, 3)];
const fallingTurns = [figures(400, 100, 0, 30, 3), figures(250, 50, 0, 15, 2), figures(100, 20, 0, 10, 1), figures(200, 40, 0, 15, 2)];

const totalLines = (values: typeof totals, last?: typeof totals): LoggedLine[] => [
  meta('session-growth', '0.152.0'),
  turnContext(1, 'gpt-5', cwd),
  ...values.map((total, index) => tokenCount(index + 2, { total, ...(last ? { last: last[index]! } : {}), limits: [limit(20 + index, 300, RESET)] })),
];

const bothKindsLines = (first: 'usage record' | 'running total'): LoggedLine[] => [
  meta('session-growth'),
  turnContext(1, 'gpt-5', cwd),
  ...totals.slice(0, 3).flatMap((total, index) => {
    const usage = turns[index]!;
    const record = (at: number): LoggedLine => usageRecord(at, `response-g${index + 1}`, usage, 'session-growth');
    const count = (at: number): LoggedLine => tokenCount(at, { total, last: usage, limits: [limit(30 + index, 300, RESET)] });
    const at = 2 + index * 2;
    return first === 'usage record' ? [record(at), count(at + 1)] : [count(at), record(at + 1)];
  }),
];

const databaseTierLines: LoggedLine[] = [
  meta('session-growth'),
  turnContext(1, 'gpt-5', cwd),
  usageRecord(2, 'response-g1', turns[0]!, 'session-growth'),
  usageRecord(3, 'response-g2', turns[1]!, 'session-growth'),
  usageRecord(4, 'response-g3', turns[2]!, 'session-growth'),
];

const growthShapes: Array<{ name: string; lines: LoggedLine[]; prioritySession?: string }> = [
  { name: 'per-response records with account, project, a fast tier and quota readings', lines: perResponseLines },
  { name: 'running totals with a last-turn figure', lines: totalLines(totals, turns) },
  { name: 'running totals without a last-turn figure', lines: totalLines(totals) },
  { name: 'running totals that go down, with a last-turn figure', lines: totalLines(fallingTotals, fallingTurns) },
  { name: 'running totals that go down, without a last-turn figure', lines: totalLines(fallingTotals) },
  { name: 'both kinds for each response, the usage record first', lines: bothKindsLines('usage record') },
  { name: 'both kinds for each response, the running total first', lines: bothKindsLines('running total') },
  { name: 'a service tier from the log database alone', lines: databaseTierLines, prioritySession: 'session-growth' },
];

for (const { name, lines, prioritySession } of growthShapes) {
  test(`SC8: ${name}: a scan before and after any cut leaves what one scan leaves`, async () => {
    assert.deepEqual(await atEachStop(lines, everyCut(lines), prioritySession), []);
  });
}

test('SC8: three scans in a row leave what one scan leaves', async () => {
  const found: string[] = [];
  for (const { name, lines, prioritySession } of growthShapes) {
    const runs = [[2, lines.length - 1], [3, 4], lines.slice(1).map((_, index) => index + 1)];
    found.push(...(await atEachStop(lines, runs, prioritySession)).map((text) => `${name}: ${text}`));
  }
  assert.deepEqual(found, []);
});

test('SC8: a scan with nothing new between two that have leaves what one scan leaves', async () => {
  const found: string[] = [];
  for (const { name, lines, prioritySession } of growthShapes) {
    found.push(...(await atEachStop(lines, [[3, 3], [4, 4]], prioritySession)).map((text) => `${name}: ${text}`));
  }
  assert.deepEqual(found, []);
});

test('SC8: a session begun on running totals and continued on per-response records keeps its older rows and adds the newer', async () => {
  await withWorld(async ({ codexHome, store, scan, clean }) => {
    const older = totalLines(totals.slice(0, 2), turns.slice(0, 2));
    // The first new line follows a stored running total whose last-turn figure is another response's.
    const newer = [
      usageRecord(10, 'response-n1', turns[2]!, 'session-growth'),
      tokenCount(11, { total: totals[2]!, last: turns[2]!, limits: [limit(40, 300, RESET)] }),
      usageRecord(12, 'response-n2', turns[3]!, 'session-growth'),
      tokenCount(13, { total: totals[3]!, last: turns[3]!, limits: [limit(41, 300, RESET)] }),
    ];
    const file = sessionFile(codexHome, 'growth');
    await writeSession(file, older);
    await scan();
    const before = held(store, [file]);
    assert.deepEqual(before.records.map((row) => [row.id, row.inputTokens, row.outputTokens]),
      [[totalId('session-growth', totals[0]!), 300, 30], [totalId('session-growth', totals[1]!), 200, 15]]);
    await growSession(file, newer);
    await scan();
    const whole = held(await clean(), [file]);
    // One scan of the finished file has the newer records alone, and marks no older line as a record.
    assert.deepEqual(whole.records.map((row) => row.id), [responseId('response-n1'), responseId('response-n2')]);
    const cut = Buffer.byteLength(fileText(older));
    assert.deepEqual(allDifferences(held(store, [file]), {
      records: [...before.records, ...whole.records], readings: whole.readings, cursor: whole.cursor,
      rawEvents: [...before.rawEvents, ...whole.rawEvents.filter((row) => Number(row.sourceOffset) >= cut)],
    }), []);
  });
});

// --------------------------------------------------------------------------------------------------------------- SC8b

const repeatedLines: LoggedLine[] = [
  meta('session-growth', '0.152.0'),
  turnContext(1, 'gpt-5', cwd),
  tokenCount(2, { total: totals[0]!, last: turns[0]!, limits: [limit(50, 300, RESET)] }),
  tokenCount(3, { total: totals[0]!, last: turns[0]!, limits: [limit(51, 300, RESET)] }),
  tokenCount(4, { total: totals[1]!, last: turns[1]! }),
];

// What each stored Codex record counts and which line it came from.
const counted = (store: Store, lines: LoggedLine[]): Row[] => {
  const offsets = lineOffsets(lines);
  return store.records().map((row) => ({ id: row.id, line: offsets.indexOf(row.sourceOffset), at: row.at, session: row.sessionId,
    inputTokens: row.inputTokens, outputTokens: row.outputTokens, cacheReadTokens: row.cacheReadTokens,
    cacheWrite5mTokens: row.cacheWrite5mTokens, cacheWrite1hTokens: row.cacheWrite1hTokens, reasoningTokens: row.reasoningTokens }));
};
const wantedCount = (line: number, total: typeof totals[number], tokens: typeof totals[number]): Row =>
  ({ id: totalId('session-growth', total), line, at: minute(line), session: 'session-growth', ...tokensOf(tokens) });

async function scannedAt(lines: LoggedLine[], stops: number[], check: (store: Store) => void): Promise<void> {
  await withWorld(async ({ codexHome, store, scan }) => {
    const file = sessionFile(codexHome, 'growth');
    let written = 0;
    for (const stop of [...stops, lines.length]) {
      if (written === 0) await writeSession(file, lines.slice(0, stop)); else await growSession(file, lines.slice(written, stop));
      written = stop;
      await scan();
    }
    check(store);
  });
}

test('SC8b: a running total logged twice is one record with the first line\'s tokens, in one scan', async () => {
  await scannedAt(repeatedLines, [], (store) => {
    assert.deepEqual(counted(store, repeatedLines), [wantedCount(2, totals[0]!, turns[0]!), wantedCount(4, totals[1]!, turns[1]!)]);
  });
});

test('SC8b: a running total logged twice is one record with the first line\'s tokens, cut between the two lines', async () => {
  await scannedAt(repeatedLines, [3], (store) => {
    assert.deepEqual(counted(store, repeatedLines), [wantedCount(2, totals[0]!, turns[0]!), wantedCount(4, totals[1]!, turns[1]!)]);
  });
});

test('SC8b: a line whose five figures equal the previous total\'s is no record, whatever its total_tokens says', async () => {
  const lines = [...repeatedLines.slice(0, 3), tokenCount(3, { total: { ...totals[0]!, total_tokens: 999 }, last: turns[0]! })];
  await scannedAt(lines, [], (store) => {
    assert.deepEqual(counted(store, lines), [wantedCount(2, totals[0]!, turns[0]!)]);
  });
});

test('SC8b: the quota reading on a repeated running total is still stored', async () => {
  await scannedAt(repeatedLines, [], (store) => {
    assert.deepEqual(store.quotaObservations().map((row) => [row.usedPercent, row.observedAt]), [[50, minute(2)], [51, minute(3)]]);
  });
});

// The first total, a lower one, then the first again: the third line counts what was used since the second.
const returningLines: LoggedLine[] = [
  meta('session-growth', '0.152.0'),
  turnContext(1, 'gpt-5', cwd),
  tokenCount(2, { total: totals[0]!, last: turns[0]! }),
  tokenCount(3, { total: fallingTotals[2]!, last: fallingTurns[2]! }),
  tokenCount(4, { total: totals[0]!, last: figures(300, 80, 0, 20, 2) }),
];
const returningRecord = (store: Store): Row[] => counted(store, returningLines).filter((row) => row.line === 4);

test('SC8b: a total that comes back after going down is not a repeat, in one scan', async () => {
  await scannedAt(returningLines, [], (store) => {
    assert.deepEqual(returningRecord(store), [wantedCount(4, totals[0]!, figures(300, 80, 0, 20, 2))]);
  });
});

test('SC8b: a total that comes back after going down is not a repeat, cut before it', async () => {
  await scannedAt(returningLines, [4], (store) => {
    assert.deepEqual(returningRecord(store), [wantedCount(4, totals[0]!, figures(300, 80, 0, 20, 2))]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- SC9

type Place = 'still in place' | 'moved to archived_sessions' | 'deleted';

const reportRows = (store: Store) => buildReport(store, { by: 'session', tree: false }).rows;
const sum = (store: Store): [number, number, number] => store.records().reduce<[number, number, number]>(
  ([input, cache, output], row) => [input + row.inputTokens, cache + row.cacheReadTokens, output + row.outputTokens], [0, 0, 0]);

// The wrong store of one file, the file put where the case says, then one scan. Returns that store and the clean one.
async function repaired(world: World, file: WrongFile, place: Place, later: LoggedLine[] = []): Promise<{ clean: Store; files: string[]; leaveOut: string[] }> {
  const { codexHome, store, scan } = world;
  const target = sessionFile(codexHome, 'wrong');
  const moved = path.join(codexHome, 'archived_sessions', 'rollout-wrong.jsonl');
  if (file.prioritySession) await writeTiers(codexHome, [file.prioritySession]);
  await writeSession(target, file.lines);
  await plantWrongStore(store, target, file);
  assert.ok(store.records().some((row) => row.sessionId === 'unknown'), 'the planted store is wrong');
  if (later.length > 0) await growSession(target, later);
  let clean: Store | undefined;
  if (place === 'deleted') { clean = await world.clean(); await rm(target); }
  if (place === 'moved to archived_sessions') { await mkdir(path.dirname(moved), { recursive: true }); await rename(target, moved); }
  await scan();
  // A moved file's rows may name the path they were first read from or the one it has now.
  return { clean: clean ?? await world.clean(), files: [target, moved], leaveOut: place === 'moved to archived_sessions' ? ['sourceFile', 'sourceOffset'] : [] };
}

function repairDifferences(store: Store, clean: Store, leaveOut: string[] = []): string[] {
  const reported = reportRows(store); const wanted = reportRows(clean);
  return [
    ...differences('records', rowsOf(store.records()), rowsOf(clean.records()), leaveOut),
    ...differences('readings', rowsOf(store.quotaObservations()), rowsOf(clean.quotaObservations())),
    ...store.records().filter((row) => row.sessionId === 'unknown').map((row) => `records ${row.id}: session unknown`),
    ...(JSON.stringify(reported) === JSON.stringify(wanted) ? [] : [`report: ${JSON.stringify(reported)}, wanted ${JSON.stringify(wanted)}`]),
  ];
}

for (const file of Object.values(wrongFiles)) {
  for (const place of ['still in place', 'moved to archived_sessions', 'deleted'] as const) {
    test(`SC9: ${file.name}, the file ${place}: one scan leaves the right row for each wrong one`, async () => {
      await withWorld(async (world) => {
        const { clean, leaveOut } = await repaired(world, file, place);
        assert.deepEqual(repairDifferences(world.store, clean, leaveOut), []);
        assert.deepEqual(sum(world.store), file.counted);
      });
    });
  }
}

test('SC9: a second scan after the repair changes no row', async () => {
  const found: string[] = [];
  for (const file of Object.values(wrongFiles)) {
    for (const place of ['still in place', 'moved to archived_sessions', 'deleted'] as const) {
      await withWorld(async (world) => {
        const { files } = await repaired(world, file, place);
        const before = held(world.store, files);
        await world.scan();
        found.push(...allDifferences(held(world.store, files), before).map((text) => `${file.name}, ${place}: ${text}`));
      });
    }
  }
  assert.deepEqual(found, []);
});

test('SC9: a wrong store whose file has grown again since is right after one scan', async () => {
  const { perResponse, runningTotals, totalsWithoutLast } = wrongFiles;
  const later: Array<[WrongFile, LoggedLine[]]> = [
    [perResponse, [usageRecord(20, 'response-p4', turns[3]!, 'session-per-response'), tokenCount(21, { limits: [limit(16, 300, RESET)] })]],
    [runningTotals, [tokenCount(20, { total: totals[3]!, last: turns[3]!, limits: [limit(24, 300, RESET)] })]],
    [totalsWithoutLast, [tokenCount(20, { total: figures(500, 110, 0, 40, 4) })]],
  ];
  const found: string[] = [];
  for (const [file, lines] of later) {
    await withWorld(async (world) => {
      const target = sessionFile(world.codexHome, 'wrong');
      const { clean } = await repaired(world, file, 'still in place', lines);
      assert.ok(clean.getCursor(hashValue(target)), 'the clean scan read the grown file');
      found.push(...repairDifferences(world.store, clean).map((text) => `${file.name}: ${text}`));
    });
  }
  assert.deepEqual(found, []);
});

test('SC9: each repaired row counts as an updated record, and none as added', async () => {
  const found: string[] = [];
  for (const file of [wrongFiles.perResponse, wrongFiles.runningTotals, wrongFiles.totalsWithoutLast]) {
    for (const place of ['still in place', 'deleted'] as const) {
      await withWorld(async ({ codexHome, store, scan }) => {
        const target = sessionFile(codexHome, 'wrong');
        await writeSession(target, file.lines);
        await plantWrongStore(store, target, file);
        if (place === 'deleted') await rm(target);
        const { recordsAdded, recordsUpdated } = await scan();
        if (recordsAdded !== 0 || recordsUpdated !== file.wrong.length) {
          found.push(`${file.name}, ${place}: ${recordsAdded} added and ${recordsUpdated} updated, wanted 0 and ${file.wrong.length}`);
        }
      });
    }
  }
  assert.deepEqual(found, []);
});

// Files with no session_meta, whose lines name no session either.
const unplaced: WrongFile = {
  name: 'no session_meta', version: 'unknown', wrongFrom: 0,
  lines: [turnContext(40, 'gpt-5', cwd), usageRecord(41, 'response-u1', turns[1]!), usageRecord(42, 'response-u2', turns[2]!)],
  right: [], readings: [], counted: [350, 150, 30],
  wrong: [{ line: 1, id: responseId('response-u1'), tokens: turns[1]!, session: 'unknown', cwd, model: 'gpt-5' },
    { line: 2, id: responseId('response-u2'), tokens: turns[2]!, session: 'unknown', cwd, model: 'gpt-5' }],
};
const unplacedTotals: WrongFile = {
  name: 'no session_meta, running totals', version: 'unknown', wrongFrom: 0,
  lines: [turnContext(43, 'gpt-5', cwd), tokenCount(44, { total: totals[1]!, last: turns[1]! })],
  right: [], readings: [], counted: [200, 50, 15],
  wrong: [{ line: 1, id: totalId('unknown', totals[1]!), tokens: turns[1]!, session: 'unknown', cwd, model: 'gpt-5' }],
};
// The session_meta line stands after the first usage line, so it says nothing of that line.
const metaAfter: WrongFile = {
  name: 'a session_meta after the line', version: 'unknown', wrongFrom: 0, versions: { 1: '0.152.0', 2: '0.152.0' },
  lines: [tokenCount(45, { total: totals[2]!, last: turns[2]! }), sessionMeta(46, { session: 'session-late', cwd, account: 'account-late', version: '0.152.0' }),
    tokenCount(47, { total: totals[3]!, last: turns[3]! })],
  readings: [], counted: [400, 150, 45],
  right: [{ line: 2, id: totalId('session-late', totals[3]!), tokens: turns[3]!, session: 'session-late', cwd, account: 'account-late' }],
  wrong: [{ line: 0, id: totalId('unknown', totals[2]!), tokens: turns[2]!, session: 'unknown' }],
};

const recordsOf = (store: Store, target: string): StoreRecord[] => store.records().filter((row) => row.sourceFile === hashValue(target));

test('SC9: wrong rows an older build makes after a repair are repaired too, and a row that cannot be placed does not stop it', async () => {
  await withWorld(async ({ codexHome, store, scan, clean }) => {
    const rounds: Array<[string, WrongFile]> = [['first', wrongFiles.perResponse], ['second', wrongFiles.runningTotals], ['third', wrongFiles.bothKinds]];
    const stuck = sessionFile(codexHome, 'unplaced');
    await writeSession(stuck, unplaced.lines);
    await plantWrongStore(store, stuck, unplaced);
    for (const [name, file] of rounds) {
      const target = sessionFile(codexHome, name);
      await writeSession(target, file.lines);
      await plantWrongStore(store, target, file);
      await scan();
    }
    const whole = await clean();
    const placed = (target: Store): Row[] => rowsOf(target.records().filter((row) => row.sourceFile !== hashValue(stuck)));
    assert.equal(recordsOf(store, stuck).length, unplaced.wrong.length);
    assert.deepEqual([
      ...differences('records', placed(store), placed(whole)),
      ...differences('readings', rowsOf(store.quotaObservations()), rowsOf(whole.quotaObservations())),
    ], []);
  });
});

// --------------------------------------------------------------------------------------------------------------- SC10

test('SC10: a wrong row whose raw events hold no session_meta before it stays as it is, its file in place or gone', async () => {
  const found: string[] = [];
  for (const gone of [false, true]) {
    await withWorld(async ({ codexHome, store, scan }) => {
      const targets: string[] = [];
      for (const [name, file] of [['usage', unplaced], ['totals', unplacedTotals], ['late', metaAfter]] as const) {
        const target = sessionFile(codexHome, name);
        targets.push(target);
        await writeSession(target, file.lines);
        await plantWrongStore(store, target, file);
        if (gone) await rm(target);
      }
      const before = held(store, targets);
      for (let index = 0; index < 2; index += 1) {
        await scan();
        found.push(...allDifferences(held(store, targets), before).map((text) => `${gone ? 'gone' : 'in place'}, scan ${index + 1}: ${text}`));
      }
    });
  }
  assert.deepEqual(found, []);
});

test('SC10: a Codex file that never grew keeps its rows, readings, raw events and position beside a repair', async () => {
  const neverGrown: Array<[string, LoggedLine[]]> = [
    ['records', [sessionMeta(30, { session: 'session-still', cwd, account: 'account-still', version: '0.166.0' }), turnContext(31, 'gpt-5', cwd),
      settings(32, 'gpt-5', 'priority'), usageRecord(33, 'response-s1', turns[0]!), tokenCount(34, { limits: [limit(60, 300, RESET)] })]],
    ['totals', [sessionMeta(35, { session: 'session-still-totals', cwd, account: 'account-still', version: '0.152.0' }), turnContext(36, 'gpt-5', cwd),
      ...fallingTotals.map((total, index) => tokenCount(37 + index, { total, limits: [limit(61 + index, 300, RESET)] }))]],
    // An older file that truly names no account: its readings stay without one.
    ['no-account', [sessionMeta(45, { session: 'session-still-old', cwd, version: '0.152.0' }), turnContext(46, 'gpt-5', cwd),
      tokenCount(47, { total: totals[2]!, last: turns[2]!, limits: [limit(70, 300, RESET), limit(7, 10_080)] })]],
  ];
  const found: string[] = [];
  for (const gone of [false, true]) {
    await withWorld(async ({ codexHome, store, scan }) => {
      const targets: string[] = [];
      for (const [name, lines] of neverGrown) { const target = sessionFile(codexHome, name); targets.push(target); await writeSession(target, lines); }
      await scan();
      const before = held(store, targets);
      assert.equal(before.readings.filter((row) => row.accountId === null).length, 2);
      const wrong = sessionFile(codexHome, 'wrong');
      await writeSession(wrong, wrongFiles.perResponse.lines);
      await plantWrongStore(store, wrong, wrongFiles.perResponse);
      if (gone) for (const target of targets) await rm(target);
      await scan();
      const after = held(store, targets);
      const known = new Set(before.readings.map((row) => row.quotaObservationId));
      found.push(...allDifferences({
        records: after.records.filter((row) => row.sourceFile !== hashValue(wrong)), readings: after.readings.filter((row) => known.has(row.quotaObservationId)),
        rawEvents: after.rawEvents.filter((row) => row.sourceFile !== hashValue(wrong)), cursor: after.cursor,
      }, before).map((text) => `${gone ? 'gone' : 'in place'}: ${text}`));
    });
  }
  assert.deepEqual(found, []);
});

test('SC10: a fast row whose tier came from a log database since emptied stays fast, its file unchanged, grown or gone', async () => {
  const found: string[] = [];
  for (const state of ['unchanged', 'grown', 'gone'] as const) {
    await withWorld(async ({ codexHome, store, scan }) => {
      const target = sessionFile(codexHome, 'fast');
      await writeTiers(codexHome, ['session-growth']);
      await writeSession(target, databaseTierLines.slice(0, 4));
      await scan();
      const before = rowsOf(recordsOf(store, target));
      assert.deepEqual(before.map((row) => row.tier), ['fast', 'fast']);
      await writeTiers(codexHome, []);
      const wrong = sessionFile(codexHome, 'wrong');
      await writeSession(wrong, wrongFiles.runningTotals.lines);
      await plantWrongStore(store, wrong, wrongFiles.runningTotals);
      if (state === 'grown') await growSession(target, databaseTierLines.slice(4));
      if (state === 'gone') await rm(target);
      await scan();
      const ids = new Set(before.map((row) => row.id));
      found.push(...differences('records', rowsOf(recordsOf(store, target)).filter((row) => ids.has(row.id)), before).map((text) => `${state}: ${text}`));
    });
  }
  assert.deepEqual(found, []);
});

test('SC10: another machine\'s Codex row with session unknown stays, though it names the same path and line', async () => {
  await withWorld(async ({ codexHome, store, scan }) => {
    const target = sessionFile(codexHome, 'wrong');
    const file = wrongFiles.runningTotals;
    await writeSession(target, file.lines);
    await plantWrongStore(store, target, file);
    const other = [3, 4].map((line) => storedRecord({ line, id: responseId(`response-other-${line}`), tokens: turns[3]!, session: 'unknown' },
      file, hashValue(target), 'machine-other'));
    for (const row of other) store.upsertRecord(row);
    await scan();
    assert.deepEqual(differences('records', rowsOf(store.records().filter((row) => row.machineId === 'machine-other')), rowsOf(other)), []);
  });
});

test('SC10: a reading without an account that a line of another file could have written stays, and the right reading is added', async () => {
  const found: string[] = [];
  for (const gone of [false, true]) {
    await withWorld(async ({ codexHome, store, scan }) => {
      const file = wrongFiles.runningTotals;
      // The other file names no account and no model, and has the same limits at the same time as the wrong file's line 3.
      const shared = [limit(22, 300, RESET), limit(4, 10_080)];
      const otherLines = [sessionMeta(2, { session: 'session-other', cwd, version: '0.152.0' }), tokenCount(3, { limits: shared })];
      const other = sessionFile(codexHome, 'other');
      await writeSession(other, otherLines);
      await scan();
      const without = rowsOf(store.quotaObservations());
      assert.deepEqual(without.map((row) => [row.accountId, row.scope]), [[null, 'all-models'], [null, 'all-models']]);
      const target = sessionFile(codexHome, 'wrong');
      await writeSession(target, file.lines);
      await plantWrongStore(store, target, file);
      assert.equal(store.quotaObservations().length, 3, 'the wrong readings are the other file\'s own rows');
      if (gone) await rm(other);
      await scan();
      const placed = [{ line: 2, window: limit(20, 300, RESET) }, ...shared.map((window) => ({ line: 3, window }))]
        .map((reading) => storedReading({ ...reading, account: 'account-totals', model: 'gpt-5' }, file, store.machineId));
      found.push(...differences('readings', rowsOf(store.quotaObservations()), [...without, ...rowsOf(placed)])
        .map((text) => `the other file ${gone ? 'gone' : 'in place'}: ${text}`));
    });
  }
  assert.deepEqual(found, []);
});
