// A Codex session log that is rewritten in place keeps its usage once (FK13): scan, rewrite, scan, scan, and the rows and
// tokens are the right ones after each. Each test compares what the store holds with rows written out here; how the
// reader knows that a log was rewritten is not asserted anywhere, nor on which line a row stands after it.
// The same holds for a log that comes out longer, or as long as it was (FK14); a log that only grew is read on from where it was.
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { hashValue, openStore, type RawEvent, type Store, type StoreRecord } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { performUpdate } from '../../update/index.js';
import { childLines, forkMeta, PARENT, parentLines, plantReleasedStore, response, summed } from './fixtures/forks.js';
import { figures, fileText, growSession, lineOffsets, minute, openMachineStore, sessionFile, totalId, type LoggedLine } from './fixtures/growth.js';
import {
  FORKED, leftTwiceForChild, leftTwiceForLone, leftTwiceForParent, lengthenLog, manyTurns, namedOnce, namedTwice, namesAFork, plantRewrittenStore, restarted, rewriteLog, totalTurn,
  withMessages, writeLog, type LeftTwice, type Longer, type RewriteTime,
} from './fixtures/rewritten.js';
import { scanCodex } from './read.js';

// A row: its id, its session, its minute in the hour of 10:00 UTC, and its tokens.
type Row = [id: string, session: string | null, at: string, input: number, cacheRead: number, output: number];
interface Held { records: StoreRecord[]; events: RawEvent[] }
interface Home {
  file(name: string): string;
  archive(name: string): string;
  inStore<T>(work: (store: Store) => T | Promise<T>): Promise<T>;
  // One scan: the rows it says it added and updated.
  scan(): Promise<[added: number, updated: number]>;
  // One scan: the same two, and how many files it says it read again from their start.
  scanInFull(): Promise<[added: number, updated: number, filesReRead: number]>;
  // The real update, with a Codex reader one version later than this one.
  update(): Promise<void>;
  held(): Promise<Held>;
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
    await run({ inStore, file: (name) => sessionFile(codexHome, name),
      archive: (name) => path.join(codexHome, 'archived_sessions', `rollout-${name}.jsonl.zst`),
      scan: () => inStore(async (store) => {
        const { recordsAdded, recordsUpdated } = await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
        return [recordsAdded, recordsUpdated];
      }),
      scanInFull: () => inStore(async (store) => {
        const { recordsAdded, recordsUpdated, filesReRead } = await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
        return [recordsAdded, recordsUpdated, filesReRead];
      }),
      update: async () => { await performUpdate({ storeOverride: folder, currentVersion: '0.2.1', environment: { DO_NOT_TRACK: '1' },
        readerVersions: { claude: 'claude-2', codex: 'codex-3', cursor: 'cursor-1' } }); },
      held: () => inStore((store) => ({ records: store.records(), events: store.rawEvents() })) });
  });
}

// ----------------------------------------------------------------------------------------------------- The right rows

// Turn n: 1,000 tokens in, of which 100n from the cache, and 50 + 2n out.
const TURNS = { 1: [900, 100, 52], 2: [800, 200, 54], 3: [700, 300, 56], 4: [600, 400, 58], 5: [500, 500, 60], 6: [400, 600, 62], 7: [300, 700, 64] } as const;
type Turn = keyof typeof TURNS;
const byTotal = (index: Turn, at: number, session = PARENT, use = ''): Row => [`${totalId(session, summed(index))}${use}`, session, minute(at), ...TURNS[index]];
const byResponse = (index: Turn, at: number): Row => [`codex:response:response-${index}`, PARENT, minute(at), ...TURNS[index]];

const sixTotals = (session = PARENT): Row[] => [byTotal(1, 2, session), byTotal(2, 4, session), byTotal(3, 6, session), byTotal(4, 8, session),
  byTotal(5, 10, session), byTotal(6, 12, session)];
const SIX_TURNS = 6342;
const seventhTotal = byTotal(7, 14);
const SEVEN_TURNS = 7406;
// Totals 1 to 3, and then 1 and 2 again after the restart.
const restartedRows: Row[] = [byTotal(1, 2), byTotal(2, 4), byTotal(3, 6), byTotal(1, 8, PARENT, ':2'), byTotal(2, 10, PARENT, ':2')];
const RESTARTED = 5268;
// The parent's five responses and the fork's own. The fork's copies of the parent's five totals are no rows.
const pairRows: Row[] = [byResponse(1, 2), byResponse(2, 3), byResponse(3, 4), byResponse(4, 5), byResponse(5, 6), byResponse(6, 23)];
const seventhResponse = byResponse(7, 30);
// What 0.2.0 counted for the pair: the five copied totals too.
const RELEASED_PAIR = 11_622;

const sorted = (rows: Row[]): Row[] => [...rows].sort((left, right) => left[0].localeCompare(right[0]));
const rowsIn = (held: Held): Row[] => sorted(held.records.map((row): Row => [row.id, row.sessionId, row.at, row.inputTokens, row.cacheReadTokens, row.outputTokens]));
const tokensIn = (held: Held): number => held.records.reduce((sum, row) => sum + row.inputTokens + row.cacheReadTokens + row.cacheWrite5mTokens + row.cacheWrite1hTokens + row.outputTokens, 0);

async function assertRows(home: Home, wanted: Row[], tokens: number, when: string): Promise<void> {
  const held = await home.held();
  assert.deepEqual(rowsIn(held), sorted(wanted), `other rows ${when}`);
  assert.equal(tokensIn(held), tokens, `other tokens ${when}`);
}
// One more scan says that it changed nothing, and changes nothing.
async function assertSettled(home: Home): Promise<void> {
  const before = await home.held();
  assert.deepEqual(await home.scan(), [0, 0], 'a further scan changed rows');
  assert.deepEqual(await home.held(), before);
}
async function scanned(home: Home, wanted: Row[], tokens: number, added: number, when: string): Promise<void> {
  const counts = await home.scan();
  await assertRows(home, wanted, tokens, when);
  assert.equal(counts[0], added, `another count of rows added ${when}`);
}
// The lines of a log's last content that hold a running total which no row may stand on.
async function assertNoRecords(home: Home, file: string, lines: LoggedLine[], notRecords: number[]): Promise<void> {
  const offsets = lineOffsets(lines);
  const { events } = await home.held();
  const marked = events.filter((event) => event.sourceFile === hashValue(file) && event.becameRecord).map((event) => offsets.indexOf(event.sourceOffset));
  assert.deepEqual(notRecords.filter((line) => marked.includes(line)), [], 'a covered total says that it is a record');
}

// --------------------------------------------------------------------------------------------------- One log, rewritten

interface Alone { title: string; lines: LoggedLine[]; rows: Row[]; tokens: number; time: RewriteTime; archived?: boolean }
const alone: Alone[] = [
  { title: 'a session that names itself a second time keeps its 6 rows, the modified time unchanged', lines: namedTwice(), rows: sixTotals(), tokens: SIX_TURNS, time: 'the same time' },
  { title: 'a session that names itself a second time keeps its 6 rows, the modified time earlier', lines: namedTwice(), rows: sixTotals(), tokens: SIX_TURNS, time: 'an earlier time' },
  { title: 'a session whose only session line names a fork keeps its 6 rows', lines: namesAFork(), rows: sixTotals(FORKED), tokens: SIX_TURNS, time: 'an earlier time' },
  { title: 'a session whose totals start again keeps its 5 rows, with one session line', lines: restarted(1), rows: restartedRows, tokens: RESTARTED, time: 'the same time' },
  { title: 'a session whose totals start again keeps its 5 rows, with a second session line', lines: restarted(2), rows: restartedRows, tokens: RESTARTED, time: 'the same time' },
  { title: 'a compressed archive of a session that names itself a second time keeps its 6 rows', lines: namedTwice(), rows: sixTotals(), tokens: SIX_TURNS, time: 'the same time', archived: true },
];
for (const { title, lines, rows, tokens, time, archived } of alone) {
  test(`FK13: a log rewritten in place: ${title}`, async () => {
    await withHome(async (home) => {
      const file = archived ? home.archive('alone') : home.file('alone');
      const first = withMessages(lines);
      await writeLog(file, first);
      await scanned(home, rows, tokens, rows.length, 'before the rewrite');
      await rewriteLog(file, first, { time });
      await scanned(home, rows, tokens, 0, 'after the rewrite');
      await assertSettled(home);
    });
  });
}

test('FK13: a new turn in a rewritten log, which is still shorter, counts once', async () => {
  await withHome(async (home) => {
    const file = home.file('alone'); const first = withMessages(namedTwice());
    await writeLog(file, first);
    await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
    await rewriteLog(file, first, { added: totalTurn(7) });
    await scanned(home, [...sixTotals(), seventhTotal], SEVEN_TURNS, 1, 'after the rewrite');
    await assertSettled(home);
  });
});

// ------------------------------------------------------------------------------------------- A session and its fork

type Member = 'parent' | 'fork';
const pair: Record<Member, LoggedLine[]> = { parent: parentLines(), fork: childLines() };
// By file, the lines of running totals that a response stands for.
const COVERED: Record<Member, number[]> = { parent: [3, 5, 7, 9, 11], fork: [3, 4, 5, 6, 7, 11] };
const rewrites: Array<[title: string, members: Member[]]> = [['the parent', ['parent']], ['the fork', ['fork']], ['both', ['parent', 'fork']]];

for (const [title, members] of rewrites) {
  for (const parentFirst of [true, false]) {
    test(`FK13: a session and its fork stay 6 rows, ${title} rewritten in place, the ${parentFirst ? 'parent' : 'fork'} read first`, async () => {
      await withHome(async (home) => {
        const files = { parent: home.file(parentFirst ? 'a' : 'b'), fork: home.file(parentFirst ? 'b' : 'a') };
        const contents = { parent: withMessages(pair.parent), fork: withMessages(pair.fork) };
        for (const member of ['parent', 'fork'] as const) await writeLog(files[member], contents[member]);
        await scanned(home, pairRows, SIX_TURNS, 6, 'before the rewrite');
        for (const member of members) {
          const last = await rewriteLog(files[member], contents[member], { time: parentFirst ? 'the same time' : 'an earlier time' });
          contents[member] = last;
        }
        await scanned(home, pairRows, SIX_TURNS, 0, 'after the rewrite');
        for (const member of members) await assertNoRecords(home, files[member], contents[member], COVERED[member]);
        await assertSettled(home);
      });
    });
  }
}

// ---------------------------------------------------------------------------------------- Update with a later reader

// A re-parse reads the files in the order of their hashed paths: two names whose hashes stand in the order asked for.
function namesInHashOrder(home: Home, firstRead: boolean): { one: string; other: string } {
  const [low, high] = [home.file('one'), home.file('other')].sort((left, right) => hashValue(left) < hashValue(right) ? -1 : 1);
  return firstRead ? { one: low!, other: high! } : { one: high!, other: low! };
}

for (const scannedFirst of [true, false]) {
  const when = scannedFirst ? 'after a scan of the rewritten content' : 'before any scan of the rewritten content';
  const updated = async (home: Home, rows: Row[]): Promise<void> => {
    if (scannedFirst) await scanned(home, rows, SIX_TURNS, 0, 'after the rewrite');
    await home.update();
    await assertRows(home, rows, SIX_TURNS, 'after update');
    await scanned(home, rows, SIX_TURNS, 0, 'in the scan after update');
    await assertSettled(home);
  };

  test(`FK13: update with a later reader leaves a rewritten session at 6 rows, ${when}`, async () => {
    await withHome(async (home) => {
      const file = home.file('alone'); const first = withMessages(namedTwice());
      await writeLog(file, first);
      await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
      await rewriteLog(file, first);
      await updated(home, sixTotals());
    });
  });

  for (const parentFirst of [true, false]) {
    test(`FK13: update with a later reader leaves a session and its fork, both rewritten, at 6 rows, ${when}, the ${parentFirst ? 'parent' : 'fork'} read first`, async () => {
      await withHome(async (home) => {
        const { one: parent, other: fork } = namesInHashOrder(home, parentFirst);
        const [parentBefore, forkBefore] = [withMessages(pair.parent), withMessages(pair.fork)];
        await writeLog(parent, parentBefore);
        await writeLog(fork, forkBefore);
        await scanned(home, pairRows, SIX_TURNS, 6, 'before the rewrite');
        await rewriteLog(parent, parentBefore);
        await rewriteLog(fork, forkBefore);
        await updated(home, pairRows);
      });
    });
  }
}

// ----------------------------------------------------------------- A store that 0.2.0 scanned before and after the rewrite

// The rewritten log on disk, and what 0.2.0 stored of its first content and then of this one.
async function plantTwice(home: Home, files: Array<{ target: string; left: LeftTwice; isRewritten: boolean }>): Promise<void> {
  for (const { target, left } of files) await writeLog(target, left.first.lines);
  await home.inStore((store) => plantReleasedStore(store, files.map(({ target, left }) => ({ target, file: left.first }))));
  const again = files.filter((file) => file.isRewritten);
  for (const { target, left } of again) assert.deepEqual(await rewriteLog(target, left.first.lines), left.last.lines);
  await home.inStore((store) => plantRewrittenStore(store, again));
}

for (const present of [true, false]) {
  test(`FK13: a session that 0.2.0 scanned before and after its rewrite keeps its 6 rows, the file ${present ? 'there' : 'gone'}`, async () => {
    await withHome(async (home) => {
      const target = home.file('alone');
      await plantTwice(home, [{ target, left: leftTwiceForLone, isRewritten: true }]);
      await assertRows(home, sixTotals(), SIX_TURNS, 'in the store that 0.2.0 left');
      if (!present) await rm(target);
      await scanned(home, sixTotals(), SIX_TURNS, 0, "after this version's first scan");
      await assertSettled(home);
    });
  });
}

for (const [title, members] of rewrites) {
  const plantPair = async (home: Home): Promise<{ parent: string; fork: string }> => {
    const files = { parent: home.file('a-parent'), fork: home.file('b-fork') };
    await plantTwice(home, [{ target: files.parent, left: leftTwiceForParent, isRewritten: members.includes('parent') },
      { target: files.fork, left: leftTwiceForChild, isRewritten: members.includes('fork') }]);
    const held = await home.held();
    assert.deepEqual([held.records.length, tokensIn(held)], [11, RELEASED_PAIR], 'the planted store is not the one 0.2.0 leaves');
    return files;
  };

  test(`FK13: a session and its fork that 0.2.0 scanned before and after the rewrite of ${title} lose the extra rows, the files there`, async () => {
    await withHome(async (home) => {
      await plantPair(home);
      await scanned(home, pairRows, SIX_TURNS, 0, "after this version's first scan");
      await assertSettled(home);
    });
  });

  test(`FK13: a session and its fork that 0.2.0 scanned before and after the rewrite of ${title} keep every right row and gain none, the files gone`, async () => {
    await withHome(async (home) => {
      const files = await plantPair(home);
      const before = new Set((await home.held()).records.map((row) => row.id));
      await rm(files.parent);
      await rm(files.fork);
      await home.scan();
      const held = await home.held();
      const right = new Set(pairRows.map(([id]) => id));
      assert.deepEqual(rowsIn(held).filter(([id]) => right.has(id)), sorted(pairRows), 'a right row is gone or changed');
      assert.deepEqual(held.records.map((row) => row.id).filter((id) => !before.has(id)), [], 'a row that 0.2.0 did not have');
      assert.ok(tokensIn(held) <= RELEASED_PAIR, `${tokensIn(held)} tokens, more than 0.2.0 left`);
      await assertSettled(home);
    });
  });
}

// ------------------------------------------------------------------------------------------------- What is no rewrite

// A second fork of the parent, with the five copied totals and no usage of its own yet.
const secondFork = (): LoggedLine[] => [forkMeta(24, { own: 'thread-second', session: PARENT, forkedFrom: PARENT }), ...childLines().slice(1, 8)];

test('FK13: a log that grew is no rewrite: the totals that its earlier lines cover stay covered, in a fork read before and in one read after', async () => {
  await withHome(async (home) => {
    const parent = home.file('parent');
    await writeLog(home.file('fork'), pair.fork);
    await writeLog(parent, pair.parent);
    await scanned(home, pairRows, SIX_TURNS, 6, 'before the log grew');
    await growSession(parent, [response(30, 7)]);
    await scanned(home, [...pairRows, seventhResponse], SEVEN_TURNS, 1, 'after the log grew');
    await writeLog(home.file('second'), secondFork());
    await scanned(home, [...pairRows, seventhResponse], SEVEN_TURNS, 0, 'after another fork was read');
    await assertSettled(home);
  });
});

const moves: Array<[title: string, move: (home: Home, from: string) => Promise<void>]> = [
  ['renamed', (home, from) => rename(from, home.file('renamed'))],
  ['archived and compressed', async (home, from) => {
    const text = await readFile(from, 'utf8');
    await writeLog(home.archive('parent'), pair.parent);
    assert.equal(zstdDecompressSync(await readFile(home.archive('parent'))).toString('utf8'), text, 'set-up: the archive holds another content');
    await rm(from);
  }],
];
for (const [title, move] of moves) {
  test(`FK13: a file that only moved is no rewrite: a fork read after its parent was ${title} and scanned again adds its own response alone`, async () => {
    await withHome(async (home) => {
      const parent = home.file('parent');
      await writeLog(parent, pair.parent);
      await scanned(home, pairRows.slice(0, 5), 5280, 5, 'before the move');
      await move(home, parent);
      await scanned(home, pairRows.slice(0, 5), 5280, 0, 'after the move');
      await writeLog(home.file('fork'), pair.fork);
      await scanned(home, pairRows, SIX_TURNS, 1, 'after the fork was read');
      await assertSettled(home);
    });
  });

  test(`FK13: a file that only moved is no rewrite: a fork that grows after its parent was ${title} and scanned again brings back no covered total`, async () => {
    await withHome(async (home) => {
      const parent = home.file('parent'); const fork = home.file('fork');
      await writeLog(parent, pair.parent);
      await writeLog(fork, pair.fork);
      await scanned(home, pairRows, SIX_TURNS, 6, 'before the move');
      await move(home, parent);
      await scanned(home, pairRows, SIX_TURNS, 0, 'after the move');
      await growSession(fork, [response(30, 7)]);
      await scanned(home, [...pairRows, seventhResponse], SEVEN_TURNS, 1, 'after the fork grew');
      await assertSettled(home);
    });
  });
}

// ------------------------------------------------------------------------------- A row that only the earlier content has

for (const [title, lines] of [['one session line', namedOnce()], ['a second session line', namedTwice()]] as const) {
  test(`FK13: the row of a last turn that the rewritten log does not hold stays, with ${title}`, async () => {
    await withHome(async (home) => {
      const file = home.file('alone'); const first = withMessages(lines);
      await writeLog(file, first);
      await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
      // The last turn is its turn line, its total, and the two lines without usage after each.
      const last = await rewriteLog(file, first, { lost: 6 });
      assert.ok(!fileText(last).includes(JSON.stringify(summed(6))) && fileText(last).includes(JSON.stringify(summed(5))), 'set-up: the log lost another turn');
      await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the rewrite');
      await assertSettled(home);
    });
  });
}

// ------------------------------------------------------------------------- One log, rewritten at any size and time (FK14)

// Turn n of a long session, in minute n: 1,000 tokens in, of which 10n from the cache, and 40 + 11n out.
const longTurn = (index: number): Row => [totalId(PARENT, figures(1000 * index, 5 * index * (index + 1), 0, 40 * index + 11 * index * (index + 1) / 2, 0)),
  PARENT, minute(index), 1000 - 10 * index, 10 * index, 40 + 11 * index];
const longTurns = (from: number, to: number): Row[] => Array.from({ length: to - from + 1 }, (_, index) => longTurn(from + index));

interface Lengthened { title: string; lines: LoggedLine[]; rows: Row[]; tokens: number; how: Longer }
const lengthened: Lengthened[] = [
  { title: 'a session of 6 turns that names itself a second time keeps its 6 rows, the modified time unchanged', lines: namedTwice(), rows: sixTotals(), tokens: SIX_TURNS,
    how: { time: 'the same time', filler: 150, oldEnd: 'inside a line', past: { totals: 3, turns: 2 } } },
  { title: 'a session of 6 turns that names itself a second time keeps its 6 rows, the modified time 60 seconds later', lines: namedTwice(), rows: sixTotals(), tokens: SIX_TURNS,
    how: { time: '60 seconds later', filler: 150, oldEnd: 'at the start of a line', past: { totals: 3, turns: 3 } } },
  { title: 'a long session of 6 turns, one past the old end, keeps its 6 rows', lines: manyTurns(6), rows: longTurns(1, 6), tokens: 6471,
    how: { filler: 45, oldEnd: 'inside a line', past: { totals: 1, turns: 1 } } },
  { title: 'a long session of 12 turns, two past the old end, keeps its 12 rows', lines: manyTurns(12), rows: longTurns(1, 12), tokens: 13_338,
    how: { filler: 45, oldEnd: 'inside a line', past: { totals: 2, turns: 2 } } },
  { title: 'a long session of 20 turns, four past the old end, keeps its 20 rows', lines: manyTurns(20), rows: longTurns(1, 20), tokens: 23_110,
    how: { filler: 45, oldEnd: 'inside a line', past: { totals: 4, turns: 4 } } },
  { title: 'a long session of 40 turns, eight past the old end, keeps its 40 rows', lines: manyTurns(40), rows: longTurns(1, 40), tokens: 50_620,
    how: { filler: 45, oldEnd: 'inside a line', past: { totals: 8, turns: 8 } } },
  { title: 'a session whose totals start again keeps its 5 rows, with a second session line', lines: restarted(2), rows: restartedRows, tokens: RESTARTED,
    how: { filler: 150, oldEnd: 'inside a line', past: { totals: 2, turns: 2 } } },
  { title: 'a session whose totals start again keeps its 5 rows, with one session line', lines: restarted(1), rows: restartedRows, tokens: RESTARTED,
    how: { filler: 150, oldEnd: 'inside a line', past: { totals: 2, turns: 2 } } },
  { title: 'a session whose only session line names a fork keeps its 6 rows', lines: namesAFork(), rows: sixTotals(FORKED), tokens: SIX_TURNS,
    how: { filler: 150, oldEnd: 'inside a line', past: { totals: 2, turns: 2 } } },
];
for (const { title, lines, rows, tokens, how } of lengthened) {
  test(`FK14: a log rewritten in place and longer: ${title}`, async () => {
    await withHome(async (home) => {
      const file = home.file('alone');
      await writeLog(file, lines);
      await scanned(home, rows, tokens, rows.length, 'before the rewrite');
      await lengthenLog(file, lines, how);
      await scanned(home, rows, tokens, 0, 'after the rewrite');
      await assertSettled(home);
    });
  });
}

// The 6 turns, longer, with two whole turns and one more total past the old end.
const LONGER: Longer = { filler: 150, oldEnd: 'inside a line', past: { totals: 3, turns: 2 } };
const EXACTLY: Longer = { filler: 150, oldEnd: 'at the end of the log', past: { totals: 0, turns: 0 } };

test('FK14: a log rewritten in place to exactly its old size, 60 seconds later, keeps its 6 rows', async () => {
  await withHome(async (home) => {
    const file = home.file('alone'); const first = withMessages(namedTwice());
    await writeLog(file, first);
    await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
    await lengthenLog(file, first, { ...EXACTLY, time: '60 seconds later' });
    await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the rewrite');
    await assertSettled(home);
  });
});

test('FK14: a log rewritten in place to exactly its old size and time keeps its 6 rows, and counts one more turn once when it grows', async () => {
  await withHome(async (home) => {
    const file = home.file('alone'); const first = withMessages(namedTwice());
    await writeLog(file, first);
    await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
    await lengthenLog(file, first, EXACTLY);
    await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the rewrite');
    await growSession(file, totalTurn(7));
    await scanned(home, [...sixTotals(), seventhTotal], SEVEN_TURNS, 1, 'after the rewritten log grew');
    await assertSettled(home);
  });
});

test('FK14: a new turn in a log rewritten in place and longer counts once', async () => {
  await withHome(async (home) => {
    const file = home.file('alone');
    await writeLog(file, namedTwice());
    await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
    await lengthenLog(file, namedTwice(), { ...LONGER, time: '60 seconds later', added: totalTurn(7), past: { totals: 4, turns: 3 } });
    await scanned(home, [...sixTotals(), seventhTotal], SEVEN_TURNS, 1, 'after the rewrite');
    await assertSettled(home);
  });
});

test('FK14: a log rewritten in place and longer, which grows by a turn after it was scanned again, counts that turn once', async () => {
  await withHome(async (home) => {
    const file = home.file('alone');
    await writeLog(file, namedTwice());
    await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
    await lengthenLog(file, namedTwice(), LONGER);
    await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the rewrite');
    await growSession(file, totalTurn(7));
    await scanned(home, [...sixTotals(), seventhTotal], SEVEN_TURNS, 1, 'after the rewritten log grew');
    await assertSettled(home);
  });
});

test('FK14: a log rewritten in place and longer, twice, keeps its 6 rows', async () => {
  await withHome(async (home) => {
    const file = home.file('alone');
    await writeLog(file, namedTwice());
    await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrites');
    const second = await lengthenLog(file, namedTwice(), LONGER);
    await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the first rewrite');
    await lengthenLog(file, second, { ...LONGER, filler: 500, past: { totals: 3, turns: 3 } });
    await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the second rewrite');
    await assertSettled(home);
  });
});

test('FK14: a log rewritten in place and shorter, and then longer, keeps its 6 rows', async () => {
  await withHome(async (home) => {
    const file = home.file('alone'); const first = withMessages(namedTwice());
    await writeLog(file, first);
    await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrites');
    const second = await rewriteLog(file, first);
    await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the shorter rewrite');
    await lengthenLog(file, second, { ...LONGER, past: { totals: 2, turns: 2 } });
    await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the longer rewrite');
    await assertSettled(home);
  });
});

for (const scannedFirst of [true, false]) {
  test(`FK14: update with a later reader leaves a log rewritten in place and longer at 6 rows, ${scannedFirst ? 'after a scan' : 'before any scan'} of the new content`, async () => {
    await withHome(async (home) => {
      const file = home.file('alone');
      await writeLog(file, namedTwice());
      await scanned(home, sixTotals(), SIX_TURNS, 6, 'before the rewrite');
      await lengthenLog(file, namedTwice(), LONGER);
      if (scannedFirst) await scanned(home, sixTotals(), SIX_TURNS, 0, 'after the rewrite');
      await home.update();
      await assertRows(home, sixTotals(), SIX_TURNS, 'after update');
      await scanned(home, sixTotals(), SIX_TURNS, 0, 'in the scan after update');
      await assertSettled(home);
    });
  });
}

// 0.2.0 counts the five copied totals of this pair before and after such a rewrite, so what is pinned after it is the outer
// limit: every right row is there unchanged, and the sum is not above what 0.2.0 has.
const PAIR_LONGER: Record<Member, Longer> = {
  parent: { filler: 200, oldEnd: 'inside a line', past: { totals: 2, turns: 0 } }, fork: { filler: 200, oldEnd: 'inside a line', past: { totals: 2, turns: 1 } },
};
for (const [title, members] of rewrites) {
  for (const parentFirst of [true, false]) {
    test(`FK14: a session and its fork keep their 6 rows and count no more than 0.2.0 does, ${title} rewritten in place and longer, the ${parentFirst ? 'parent' : 'fork'} read first`, async () => {
      await withHome(async (home) => {
        const files = { parent: home.file(parentFirst ? 'a' : 'b'), fork: home.file(parentFirst ? 'b' : 'a') };
        for (const member of ['parent', 'fork'] as const) await writeLog(files[member], pair[member]);
        await scanned(home, pairRows, SIX_TURNS, 6, 'before the rewrite');
        for (const member of members) await lengthenLog(files[member], pair[member], PAIR_LONGER[member]);
        await home.scan();
        const held = await home.held();
        const right = new Set(pairRows.map(([id]) => id));
        assert.deepEqual(rowsIn(held).filter(([id]) => right.has(id)), sorted(pairRows), 'a right row is gone or changed after the rewrite');
        assert.ok(tokensIn(held) <= RELEASED_PAIR, `${tokensIn(held)} tokens after the rewrite, more than 0.2.0 has`);
        await assertSettled(home);
      });
    });
  }
}

// ------------------------------------------------------------------------------------ A log that only grew is no rewrite

const lineKey = (event: RawEvent): string => `${event.sourceFile}:${event.sourceOffset}`;

// Adds text to the end of a log, a minute after it was last written, and scans twice. The scan that sees it reads no file
// again from its start, adds the new turns alone, and leaves every earlier row and stored line as it was.
async function assertReadOn(home: Home, file: string, added: string, earlier: Row[], fresh: { rows: Row[]; tokens: number }): Promise<void> {
  const before = await home.held();
  assert.deepEqual(rowsIn(before), sorted(earlier), 'other rows before the log grew');
  const { mtimeMs } = await stat(file);
  await appendFile(file, added);
  await utimes(file, mtimeMs / 1000 + 60, mtimeMs / 1000 + 60);
  const counts = await home.scanInFull();
  await assertRows(home, [...earlier, ...fresh.rows], fresh.tokens, 'after the log grew');
  assert.deepEqual(counts, [fresh.rows.length, 0, 0], 'other counts of rows added, rows updated and files read again');
  const after = await home.held();
  const [known, stored] = [new Set(before.records.map((row) => row.id)), new Set(before.events.map(lineKey))];
  assert.deepEqual(after.records.filter((row) => known.has(row.id)), before.records, 'an earlier row changed');
  assert.deepEqual(after.events.filter((event) => stored.has(lineKey(event))), before.events, 'an earlier stored line is gone or changed');
  assert.deepEqual(await home.scanInFull(), [0, 0, 0], 'a further scan changed rows or read a file again');
  assert.deepEqual(await home.held(), after, 'a further scan changed the store');
}

const twenty = manyTurns(20);
// The session line, and two lines for each turn; the second session line stands after turn 10.
for (const [title, earlier, lines] of [['6 turns, by its second session line and 14 more turns', 6, 13], ['12 turns and two session lines, by 8 more turns', 12, 26]] as const) {
  test(`FK14: a log that only grew is read on from where it was: from ${title}`, async () => {
    await withHome(async (home) => {
      const file = home.file('alone');
      await writeLog(file, twenty.slice(0, lines));
      await home.scan();
      await assertReadOn(home, file, fileText(twenty.slice(lines)), longTurns(1, earlier), { rows: longTurns(earlier + 1, 20), tokens: 23_110 });
    });
  });
}

const sixText = fileText(namedTwice());
const seventhText = fileText(totalTurn(7));
const withCarriageReturns = (text: string): string => text.replaceAll('\n', '\r\n');
const grownTexts: Array<[title: string, text: string, added: string]> = [
  ['by one turn', sixText, seventhText],
  ['by one turn, with a carriage return at each line end', withCarriageReturns(sixText), withCarriageReturns(seventhText)],
  ['by one turn, with a blank line after each line', sixText.replaceAll('\n', '\n\n'), seventhText.replaceAll('\n', '\n\n')],
  ['by one turn, with a last line before it that cannot be parsed', `${sixText}{"timestamp":"${minute(12)}","type":"event_m\n`, seventhText],
];
for (const [title, text, added] of grownTexts) {
  test(`FK14: a log that only grew is read on from where it was: ${title}`, async () => {
    await withHome(async (home) => {
      const file = home.file('alone');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
      await home.scan();
      await assertReadOn(home, file, added, sixTotals(), { rows: [seventhTotal], tokens: SEVEN_TURNS });
    });
  });
}

test('FK14: a log that only grew is read on from where it was: its last line was not yet ended at the scan before', async () => {
  await withHome(async (home) => {
    const file = home.file('alone');
    const cut = sixText.length - 100;
    assert.ok(cut > lineOffsets(namedTwice()).at(-1)!, 'set-up: the cut is not inside the last line');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, sixText.slice(0, cut));
    await home.scan();
    await assertReadOn(home, file, `${sixText.slice(cut)}${seventhText}`, sixTotals().slice(0, 5), { rows: [sixTotals()[5]!, seventhTotal], tokens: SEVEN_TURNS });
  });
});

test('FK14: a log that only grew is read on from where it was: 0.2.0 scanned it last', async () => {
  await withHome(async (home) => {
    const target = home.file('alone'); const file = leftTwiceForLone.first;
    await writeLog(target, file.lines);
    await home.inStore((store) => plantReleasedStore(store, [{ target, file }]));
    await assertReadOn(home, target, seventhText, sixTotals(), { rows: [seventhTotal], tokens: SEVEN_TURNS });
  });
});
