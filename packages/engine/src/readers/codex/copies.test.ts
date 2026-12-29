// Which running totals are new usage, where other files hold them too or they come back (FK7 to FK12), and what the rows
// that stay say: their time, their place and their figures. Every case is read in every order of its files, in one scan
// and in a scan for each file, and has one set of rows, written out here.
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { hashValue, openStore, type RawEvent, type Store, type StoreRecord } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { performUpdate } from '../../update/index.js';
import {
  agentLikeFirstTotal, agentLikeSecondTotal, compactedForked, continuedForked, copyAfterRestart, damagedAfterItsTotal, damagedFirst, damagedFirstTotalFirst,
  damagedForked, damagedLater, lastTurnsOfPersonFork, leftForCompacted, leftForContinuedFork, olderAgainAlone, olderAgainForked, plantLeftStore, restartedForked,
  sum, twoAgents, withoutSessionLine, type Files, type LeftStore,
} from './fixtures/copies.js';
import { PARENT } from './fixtures/forks.js';
import { lineOffsets, openMachineStore, responseId, sessionFile, totalId, writeSession } from './fixtures/growth.js';
import { scanCodex } from './read.js';

// Where a row stands: its file, its line, and its time in the hour of 10:00 UTC.
type Place = [file: string, line: number, minute: string];
interface Wanted { id: string; session: string | null; input: number; cacheRead: number; output: number; place?: Place }
interface Case {
  files: Files;
  rows: Wanted[];
  tokens: number;
  // By file, the lines of running totals that are no record.
  notRecords: Record<string, number[]>;
  // By the files in the order read, one scan each: the rows each scan says it added and updated.
  counts?: Record<string, Array<[added: number, updated: number]>>;
}

// Response n has 1,000 + 10n tokens in, of which 100n from the cache, and 50 + n out.
const FIGURES = { 1: [910, 100, 51], 2: [820, 200, 52], 3: [730, 300, 53], 4: [640, 400, 54], 5: [550, 500, 55] } as const;
type Index = keyof typeof FIGURES;
const wanted = (id: string, session: string, [input, cacheRead, output]: readonly [number, number, number], place?: Place): Wanted =>
  ({ id, session, input, cacheRead, output, ...(place ? { place } : {}) });
const answered = (id: string, index: Index, place?: Place, session = PARENT): Wanted => wanted(responseId(id), session, FIGURES[index], place);
// The running total after the responses named, with the figures of the last of them.
const counted = (upTo: number[], index: Index, place: Place, session = PARENT): Wanted => wanted(totalId(session, sum(...upTo)), session, FIGURES[index], place);

interface Held { records: StoreRecord[]; events: RawEvent[] }
interface Home {
  inStore<T>(work: (store: Store) => T | Promise<T>): Promise<T>;
  scan(): Promise<[added: number, updated: number]>;
  // The real update, with a Codex reader one version later than this one.
  update(): Promise<void>;
  held(): Promise<Held>;
  target(name: string): string;
}

async function withHome(run: (home: Home) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex'); const folder = path.join(root, 'store');
    await (await openMachineStore(folder)).close();
    await mkdir(path.join(codexHome, 'sessions'), { recursive: true });
    const inStore: Home['inStore'] = async (work) => {
      const store = await openStore({ storeOverride: folder });
      try { return await work(store); } finally { await store.close(); }
    };
    await run({ inStore, target: (name) => sessionFile(codexHome, name),
      scan: () => inStore(async (store) => {
        const { recordsAdded, recordsUpdated } = await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
        return [recordsAdded, recordsUpdated];
      }),
      update: async () => { await performUpdate({ storeOverride: folder, currentVersion: '0.2.1', environment: { DO_NOT_TRACK: '1' },
        readerVersions: { claude: 'claude-2', codex: 'codex-3', cursor: 'cursor-1' } }); },
      held: () => inStore((store) => ({ records: store.records(), events: store.rawEvents() })) });
  });
}

type Targets = Record<string, string>;
const byId = <T extends { id: string }>(rows: T[]): T[] => [...rows].sort((left, right) => left.id.localeCompare(right.id));
// The file and the line of an offset, as the case names them.
function placeOf(files: Files, targets: Targets, at: { sourceFile: string; sourceOffset: number }): [file: string, line: number] {
  const name = Object.keys(files).find((key) => hashValue(targets[key]!) === at.sourceFile) ?? 'another file';
  return [name, files[name] ? lineOffsets(files[name]).indexOf(at.sourceOffset) : -1];
}

function assertHeld(held: Held, { files, rows, tokens, notRecords }: Case, targets: Targets): void {
  const placed = new Set(rows.filter((row) => row.place).map((row) => row.id));
  const found = held.records.map((row): Wanted => ({ id: row.id, session: row.sessionId, input: row.inputTokens, cacheRead: row.cacheReadTokens, output: row.outputTokens,
    ...(placed.has(row.id) ? { place: [...placeOf(files, targets, row), row.at] } : {}) }));
  assert.deepEqual(byId(found), byId(rows.map((row) => row.place ? { ...row, place: [row.place[0], row.place[1], `2026-11-14T${row.place[2]}:00.000Z`] } : row)));
  assert.equal(held.records.reduce((all, row) => all + row.inputTokens + row.cacheReadTokens + row.cacheWrite5mTokens + row.cacheWrite1hTokens + row.outputTokens, 0), tokens);
  const marked = held.events.filter((event) => event.becameRecord).map((event) => placeOf(files, targets, event).join(' '));
  assert.deepEqual(Object.entries(notRecords).flatMap(([name, lines]) => lines.map((line) => `${name} ${line}`)).filter((line) => marked.includes(line)), [],
    'a line that is no record is marked as one');
  assert.deepEqual(held.records.filter((row) => !marked.includes(placeOf(files, targets, row).join(' '))).map((row) => row.id), [], 'a row whose stored event says it is no record');
}

async function assertSettled(home: Home): Promise<void> {
  const before = await home.held();
  assert.deepEqual(await home.scan(), [0, 0], 'a further scan changed rows');
  assert.deepEqual(await home.held(), before);
}

function ordersOf(names: string[]): string[][] {
  return names.length < 2 ? [names] : names.flatMap((name) => ordersOf(names.filter((other) => other !== name)).map((rest) => [name, ...rest]));
}
interface Reading { order: string[]; scans: 'one scan' | 'a scan each' }
const readingsOf = (files: Files): Reading[] => {
  const orders = ordersOf(Object.keys(files));
  return orders.flatMap((order): Reading[] => order.length === 1 ? [{ order, scans: 'one scan' }] : [{ order, scans: 'one scan' }, { order, scans: 'a scan each' }]);
};
// One scan reads its files in the order of their names, so a name begins with its place in the order asked for.
async function read(home: Home, files: Files, { order, scans }: Reading): Promise<{ targets: Targets; counts: Array<[number, number]> }> {
  const targets = Object.fromEntries(order.map((name, index) => [name, home.target(`${index}-${name}`)]));
  const counts: Array<[number, number]> = [];
  for (const [index, name] of order.entries()) {
    await writeSession(targets[name]!, files[name]!);
    if (scans === 'a scan each' || index === order.length - 1) counts.push(await home.scan());
  }
  return { targets, counts };
}
const said = ({ order, scans }: Reading): string => order.length === 1 ? 'in a scan' : `${scans}, ${order.join(' then ')}`;

function testInEveryOrder(title: string, wantedCase: Case): void {
  for (const reading of readingsOf(wantedCase.files)) {
    test(`${title}: ${said(reading)}`, async () => {
      await withHome(async (home) => {
        const { targets, counts } = await read(home, wantedCase.files, reading);
        assertHeld(await home.held(), wantedCase, targets);
        const wantedCounts = reading.scans === 'one scan' ? [[wantedCase.rows.length, 0]] : wantedCase.counts?.[reading.order.join(' then ')];
        if (wantedCounts) assert.deepEqual(counts, wantedCounts, 'rows added and updated, by scan');
        await assertSettled(home);
      });
    });
  }
}

// A re-parse reads the files in the order of their hashed paths: names whose hashes stand in the order asked for.
function hashedTargets(home: Home, order: string[]): Targets {
  const targets: Targets = {};
  let last = '';
  for (const [index, name] of order.entries()) {
    const candidates = Array.from({ length: 64 }, (_, number) => home.target(`${name}-${number}`)).sort((left, right) => hashValue(left) < hashValue(right) ? -1 : 1);
    // The lowest hash first, and of the last file the highest.
    const target = index === order.length - 1 ? candidates.at(-1)! : candidates.find((candidate) => hashValue(candidate) > last)!;
    assert.ok(hashValue(target) > last);
    targets[name] = target; last = hashValue(target);
  }
  return targets;
}
async function writeAll(files: Files, targets: Targets): Promise<void> {
  for (const [name, lines] of Object.entries(files)) await writeSession(targets[name]!, lines);
}

function testInReparse(title: string, wantedCase: Case): void {
  for (const order of ordersOf(Object.keys(wantedCase.files))) {
    test(`${title}: in a re-parse, with rows and marks taken away${order.length > 1 ? `, ${order.join(' then ')}` : ''}`, async () => {
      await withHome(async (home) => {
        const targets = hashedTargets(home, order);
        await writeAll(wantedCase.files, targets);
        await home.scan();
        await home.inStore((store) => {
          store.database.run('DELETE FROM records');
          store.database.run('UPDATE rawEvents SET becameRecord = 0');
        });
        await home.update();
        assertHeld(await home.held(), wantedCase, targets);
        await assertSettled(home);
      });
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------- FK7

const laterRows = (line: number, minute: string): Wanted[] => [answered('response-1', 1, ['alone', 2, '10:02']),
  counted([1, 2], 2, ['alone', line, minute]), answered('response-3', 3, ['alone', 8, '10:08'])];
const damagedCases: Record<string, Case> = {
  'after a good response, the total after it': { files: damagedLater, rows: laterRows(6, '10:06'), tokens: 3216, notRecords: { alone: [3, 9] } },
  'after a good response, the total before it': { files: damagedAfterItsTotal, rows: laterRows(5, '10:05'), tokens: 3216, notRecords: { alone: [3, 9] } },
  'the first of its file, the total before it': { files: damagedFirstTotalFirst, tokens: 2133, notRecords: { alone: [5] },
    rows: [counted([1], 1, ['alone', 2, '10:02']), answered('response-2', 2, ['alone', 6, '10:06'])] },
  'the first of its file, the total after it': { files: damagedFirst, tokens: 2133, notRecords: { alone: [6] },
    rows: [counted([1], 1, ['alone', 3, '10:03']), answered('response-2', 2, ['alone', 5, '10:05'])] },
  'in a session with a fork that copied its total': { files: damagedForked, tokens: 4310, notRecords: { parent: [3, 9], child: [3, 7, 10] },
    rows: [answered('response-1', 1, ['parent', 2, '10:02']), counted([1, 2], 2, ['parent', 6, '10:06']), answered('response-3', 3, ['parent', 8, '10:08']),
      answered('response-child', 4, ['child', 9, '10:29'])],
    counts: { 'parent then child': [[3, 0], [1, 0]], 'child then parent': [[4, 0], [2, 3]] } },
};
for (const [title, damagedCase] of Object.entries(damagedCases)) {
  testInEveryOrder(`FK7: a response line without a valid time leaves its total as a row, ${title}`, damagedCase);
  testInReparse(`FK7: a response line without a valid time leaves its total as a row, ${title}`, damagedCase);
}

// ---------------------------------------------------------------------------------------------------------------- FK8

testInEveryOrder("FK8: a sub-agent that copied the last turns of a person's fork adds its own response alone", {
  files: lastTurnsOfPersonFork, tokens: 5415, notRecords: { origin: [3, 6], person: [4, 7, 10, 13], agent: [2, 4, 7] },
  // Two files hold responses 1 and 2, under two sessions' files but one session line: their place is not said here.
  rows: [answered('response-1', 1, undefined, 'session-origin'), answered('response-2', 2, undefined, 'session-origin'),
    answered('response-3', 3, ['person', 9, '10:29'], 'session-origin'), answered('response-4', 4, ['person', 12, '10:32'], 'session-origin'),
    answered('response-agent', 5, ['agent', 6, '10:46'], 'session-person')],
});

testInEveryOrder('FK8: of two files without a session line, neither covers a total of the other', {
  files: withoutSessionLine, tokens: 3194, notRecords: { other: [4] },
  rows: [counted([1], 1, ['one', 1, '10:01'], 'unknown'), counted([2], 2, ['other', 1, '10:21'], 'unknown'), answered('response-other', 1, ['other', 3, '10:23'], 'unknown')],
  counts: { 'one then other': [[1, 0], [2, 0]], 'other then one': [[2, 0], [1, 0]] },
});

// ---------------------------------------------------------------------------------------------------------------- FK9

testInEveryOrder('FK9: two sub-agents of one session with equal first responses, one before the Codex update, keep every row', {
  files: twoAgents, tokens: 4277, notRecords: { after: [3, 6] },
  rows: [counted([1], 1, ['before', 2, '10:02']), counted([1, 2], 2, ['before', 4, '10:04']),
    answered('response-after-1', 1, ['after', 2, '10:22']), answered('response-after-2', 3, ['after', 5, '10:25'])],
  counts: { 'before then after': [[2, 0], [2, 0]], 'after then before': [[2, 0], [2, 0]] },
});

const rootRows = [counted([1], 1, ['root', 2, '10:02']), counted([1, 2], 2, ['root', 4, '10:04']), answered('response-3', 3, ['root', 6, '10:06'])];
const rootCounts: Case['counts'] = { 'root then agent': [[3, 0], [1, 0]], 'agent then root': [[1, 0], [3, 0]] };
testInEveryOrder("FK9: a sub-agent whose own total equals its session's first total takes no row from it", {
  files: agentLikeFirstTotal, tokens: 4277, notRecords: { root: [7], agent: [3] },
  rows: [...rootRows, answered('response-agent', 1, ['agent', 2, '10:22'])], counts: rootCounts,
});
testInEveryOrder("FK9: a sub-agent whose own total equals its session's second total takes no row from it", {
  files: agentLikeSecondTotal, tokens: 5349, notRecords: { root: [7], agent: [3] },
  rows: [...rootRows, wanted(responseId('response-agent'), PARENT, [1730, 300, 103], ['agent', 2, '10:22'])], counts: rootCounts,
});

// --------------------------------------------------------------------------------------------------------------- FK10

testInEveryOrder('FK10: of a session that went back to an older Codex, its fork leaves out only the total that a response stands for', {
  files: olderAgainForked, tokens: 5415, notRecords: { parent: [5, 7, 9], child: [5, 12] },
  // Totals 3 and 4 are no rows in the session's own file, so they take the fork's lines.
  rows: [counted([1], 1, ['parent', 2, '10:02']), answered('response-2', 2, ['parent', 4, '10:04']), counted([1, 2, 3], 3, ['child', 7, '10:27']),
    counted([1, 2, 3, 4], 4, ['child', 9, '10:29']), answered('response-child', 5, ['child', 11, '10:31'])],
  counts: { 'parent then child': [[2, 0], [3, 0]], 'child then parent': [[5, 0], [1, 2]] },
});

testInEveryOrder('FK10: a session that went back to an older Codex, alone, leaves out its totals after the first response', {
  files: olderAgainAlone, tokens: 2133, notRecords: { alone: [5, 7, 9] },
  rows: [counted([1], 1, ['alone', 2, '10:02']), answered('response-2', 2, ['alone', 4, '10:04'])],
});

// --------------------------------------------------------------------------------------------------------------- FK11

testInEveryOrder('FK11: a running total that comes back after a restart counts each use once, in a session and its fork', {
  files: restartedForked, tokens: 5371, notRecords: { parent: [5, 8, 11], child: [5, 7, 9, 12] },
  rows: [counted([1], 1, ['parent', 2, '10:02']), answered('response-2', 2, ['parent', 4, '10:04']), answered('response-3', 1, ['parent', 7, '10:07']),
    answered('response-4', 2, ['parent', 10, '10:10']), answered('response-child', 5, ['child', 11, '10:31'])],
  counts: { 'parent then child': [[4, 0], [1, 0]], 'child then parent': [[5, 0], [3, 4]] },
});

// --------------------------------------------------------------------------------------------------------------- FK12

const compacted: Case = {
  files: compactedForked, tokens: 4310, notRecords: { parent: [5, 8], child: [3, 6] },
  // The fork's copy of total 2 is a compaction's line, with zero last-turn figures.
  rows: [counted([1], 1, ['parent', 2, '10:02']), counted([1, 2], 2, ['parent', 4, '10:04']), answered('response-3', 3, ['parent', 7, '10:07']),
    answered('response-child', 4, ['child', 5, '10:25'])],
  counts: { 'parent then child': [[3, 0], [1, 0]], 'child then parent': [[3, 0], [2, 2]] },
};
const continued: Case = {
  files: continuedForked, tokens: 5415, notRecords: { parent: [7, 10], child: [7, 9, 12] },
  rows: [counted([1], 1, ['parent', 2, '10:02']), counted([1, 2], 2, ['parent', 4, '10:04']), answered('response-3', 3, ['parent', 6, '10:06']),
    answered('response-4', 4, ['parent', 9, '10:09']), answered('response-child', 5, ['child', 11, '10:31'])],
  counts: { 'parent then child': [[4, 0], [1, 0]], 'child then parent': [[5, 0], [2, 4]] },
};
const stays = { 'a compaction and then a fork of the last turns': compacted, 'a full fork of a session with totals from before a Codex update': continued };
for (const [title, stayCase] of Object.entries(stays)) testInEveryOrder(`FK12: the rows that stay have the time, place and figures of their earliest line, ${title}`, stayCase);

// Every field of every row, with the file by its name in the case.
const wholeRows = (held: Held, files: Files, targets: Targets): object[] =>
  byId(held.records).map((row) => ({ ...row, sourceFile: placeOf(files, targets, row)[0] }));
async function assertOrdersAgree(files: Files): Promise<void> {
  const found: Array<[reading: string, rows: object[]]> = [];
  for (const reading of readingsOf(files)) {
    await withHome(async (home) => {
      const { targets } = await read(home, files, reading);
      found.push([said(reading), wholeRows(await home.held(), files, targets)]);
      await assertSettled(home);
    });
  }
  const [first, ...rest] = found;
  assert.ok(first && first[1].length > 0);
  for (const [reading, rows] of rest) assert.deepEqual(rows, first[1], `${reading} differs from ${first[0]}`);
}

test('FK12: a response that several files hold is the same whole row in every order', async () => {
  await assertOrdersAgree(lastTurnsOfPersonFork);
});

const repairs: Array<[title: string, left: LeftStore, wantedCase: Case, by010: [number, number], by020: [number, number]]> = [
  ['a compaction and then a fork of the last turns', leftForCompacted, compacted, [2, 0], [0, 2]],
  ['a full fork of a session with totals from before a Codex update', leftForContinuedFork, continued, [2, 0], [0, 4]],
];
for (const [title, left, wantedCase, by010, by020] of repairs) {
  // 0.1.0 stored no row of the early totals, and only the files give those back.
  for (const [version, by, present, counts] of [['0.1.0', 'by010', true, by010], ['0.2.0', 'by020', true, by020], ['0.2.0', 'by020', false, by020]] as const) {
    test(`FK12: the first scan of a store that ${version} left gives the same rows, ${title}, the files ${present ? 'present' : 'gone'}`, async () => {
      await withHome(async (home) => {
        const targets = { parent: home.target('0-parent'), child: home.target('1-child') };
        await writeAll(left.files, targets);
        await home.inStore((store) => plantLeftStore(store, left, by, (name) => targets[name as keyof typeof targets]));
        if (!present) for (const target of Object.values(targets)) await rm(target);
        const first = await home.scan();
        assertHeld(await home.held(), wantedCase, targets);
        assert.deepEqual(first, counts, 'rows added and updated');
        await assertSettled(home);
      });
    });
  }
}

for (const [title, stayCase] of Object.entries(stays)) {
  for (const order of ordersOf(Object.keys(stayCase.files))) {
    test(`FK12: update with a later reader leaves the rows as they are, ${title}, ${order.join(' then ')}`, async () => {
      await withHome(async (home) => {
        const targets = hashedTargets(home, order);
        await writeAll(stayCase.files, targets);
        await home.scan();
        await home.update();
        assertHeld(await home.held(), stayCase, targets);
        await assertSettled(home);
      });
    });
  }
}

// -------------------------------------------------------------------------------------------------------- An open input

// No Codex path writes this file, so which rows are right is left open.
test('Open input: a copy with responses that begins after a restart is read without an error, the same in every order', async () => {
  await assertOrdersAgree(copyAfterRestart);
});
