// A running total is new usage only while no per-response record is known to stand for it (FK1 to FK7): forks, an old copy
// beside the grown file, the store 0.2.0 left, and update. Each test compares what the store holds with rows written out
// here; how the reader finds a total that is covered is not asserted anywhere.
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { hashValue, openStore, type RawEvent, type Store, type StoreRecord } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { performUpdate, type UpdateResult } from '../../update/index.js';
import {
  childLines, continuedForkLines, continuedLines, grandchildLines, leftForChild, leftForContinued, leftForParent, newerChildLines, opening, PARENT, parentLines,
  personForkLines, plantReleasedStore, response, summed, total, turn, type LineOrder,
} from './fixtures/forks.js';
import { growSession, lineOffsets, openMachineStore, sessionFile, tokenCount, totalId, usageRecord, withoutCacheWrite, writeSession, type LoggedLine } from './fixtures/growth.js';
import { scanCodex } from './read.js';

type Row = [id: string, input: number, cacheRead: number, output: number];
interface Held { records: StoreRecord[]; events: RawEvent[] }
interface Home {
  codexHome: string;
  file(name: string): string;
  inStore<T>(work: (store: Store) => T | Promise<T>): Promise<T>;
  // One scan: the rows it says it added and updated.
  scan(): Promise<[added: number, updated: number]>;
  // The real update, with a Codex reader one version later than this one.
  update(): Promise<UpdateResult>;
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
    await run({ codexHome, inStore, file: (name) => sessionFile(codexHome, name),
      scan: () => inStore(async (store) => {
        const summary = await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
        return [summary.recordsAdded, summary.recordsUpdated];
      }),
      update: () => performUpdate({ storeOverride: folder, currentVersion: '0.2.0', environment: { DO_NOT_TRACK: '1' },
        readerVersions: { claude: 'claude-2', codex: 'codex-3', cursor: 'cursor-1' } }),
      held: () => inStore((store) => ({ records: store.records(), events: store.rawEvents() })) });
  });
}

const totalRow = (index: number, input: number, cacheRead: number, output: number, session = PARENT): Row => [totalId(session, summed(index)), input, cacheRead, output];
// The seven responses, each by its own record, and the running totals 1 to 6 as rows.
const byResponse: Row[] = [
  ['codex:response:response-1', 900, 100, 52], ['codex:response:response-2', 800, 200, 54], ['codex:response:response-3', 700, 300, 56],
  ['codex:response:response-4', 600, 400, 58], ['codex:response:response-5', 500, 500, 60], ['codex:response:response-6', 400, 600, 62],
  ['codex:response:response-7', 300, 700, 64]];
const totalsOf = (session: string): Row[] => [totalRow(1, 900, 100, 52, session), totalRow(2, 800, 200, 54, session), totalRow(3, 700, 300, 56, session),
  totalRow(4, 600, 400, 58, session), totalRow(5, 500, 500, 60, session), totalRow(6, 400, 600, 62, session)];
const byTotal = totalsOf(PARENT);
const parentRows = byResponse.slice(0, 5); const forkRows = byResponse.slice(0, 6); const allRows = byResponse;
const FORK_TOKENS = 6342;
// What the rule gives for a session continued after a Codex update, and for that session with its fork.
const continuedRows = [byTotal[0]!, byTotal[1]!, byResponse[2]!, byResponse[3]!];
const continuedForkRows = [...continuedRows, byResponse[4]!];

const sorted = (rows: Row[]): Row[] => [...rows].sort((left, right) => left[0].localeCompare(right[0]));
const rowsIn = (held: Held): Row[] => sorted(held.records.map((row): Row => [row.id, row.inputTokens, row.cacheReadTokens, row.outputTokens]));
const tokensIn = (held: Held): number => held.records.reduce((sum, row) => sum + row.inputTokens + row.cacheReadTokens + row.cacheWrite5mTokens + row.cacheWrite1hTokens + row.outputTokens, 0);
// The lines of a file whose stored event says that it is a record.
function markedLines(held: Held, file: string, lines: LoggedLine[]): number[] {
  const offsets = lineOffsets(lines);
  return held.events.filter((event) => event.sourceFile === hashValue(file) && event.becameRecord).map((event) => offsets.indexOf(event.sourceOffset)).sort((left, right) => left - right);
}
function assertRows(held: Held, wanted: Row[], message?: string): void {
  assert.deepEqual(rowsIn(held), sorted(wanted), message);
  // Each row's own line says that it is a record.
  const marked = new Set(held.events.filter((event) => event.becameRecord).map((event) => `${event.sourceFile}:${event.sourceOffset}`));
  assert.deepEqual(held.records.filter((row) => !marked.has(`${row.sourceFile}:${row.sourceOffset}`)).map((row) => row.id), [], 'a row whose stored event says it is no record');
}
async function assertSettled(home: Home): Promise<void> {
  const before = await home.held();
  assert.deepEqual(await home.scan(), [0, 0], 'a further scan changed rows');
  assert.deepEqual(await home.held(), before);
}

async function moveSession(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  if (!to.endsWith('.zst')) { await rename(from, to); return; }
  await writeFile(to, zstdCompressSync(await readFile(from)));
  await rm(from);
}
// A re-parse reads the files in the order of their hashed paths: two names whose hashes stand in the order asked for.
function namesInHashOrder(home: Home, firstRead: boolean): { one: string; other: string } {
  const [low, high] = [home.file('one'), home.file('other')].sort((left, right) => hashValue(left) < hashValue(right) ? -1 : 1);
  return firstRead ? { one: low!, other: high! } : { one: high!, other: low! };
}

// Lines of the fixtures that are records: the parent's five responses, the child's own, the grandchild's own.
const RECORD_FIRST = { parent: [2, 4, 6, 8, 10], child: [10], grandchild: [14] };
const TOTAL_FIRST = { parent: [3, 5, 7, 9, 11], child: [11] };
const marksFor = (order: LineOrder) => order === 'record first' ? RECORD_FIRST : TOTAL_FIRST;

// ---------------------------------------------------------------------------------------------------------------- FK1

for (const order of ['record first', 'total first'] as const) {
  test(`FK1: a session and its fork in one scan are 6 rows and 6,342 tokens, ${order}`, async () => {
    await withHome(async (home) => {
      const parent = home.file('a-parent'); const child = home.file('b-child');
      await writeSession(parent, parentLines(order));
      await writeSession(child, childLines(order));
      const counts = await home.scan();
      const held = await home.held();
      assertRows(held, forkRows);
      assert.equal(tokensIn(held), FORK_TOKENS);
      assert.deepEqual([markedLines(held, parent, parentLines(order)), markedLines(held, child, childLines(order))], [marksFor(order).parent, marksFor(order).child]);
      assert.deepEqual(counts, [6, 0]);
      await assertSettled(home);
    });
  });
}

test("FK1: another session's running totals with the same figures stay beside a session and its fork", async () => {
  await withHome(async (home) => {
    const other = 'session-other';
    const lines = [...opening(other), ...[1, 2, 3, 4, 5].map((index) => total(1 + index, index))];
    await writeSession(home.file('a-parent'), parentLines());
    await writeSession(home.file('b-child'), childLines());
    await writeSession(home.file('c-other'), lines);
    await home.scan();
    const held = await home.held();
    assertRows(held, [...forkRows, ...totalsOf(other).slice(0, 5)]);
    assert.deepEqual(markedLines(held, home.file('c-other'), lines), [2, 3, 4, 5, 6]);
    await assertSettled(home);
  });
});

// ---------------------------------------------------------------------------------------------------------------- FK2

test('FK2: the fork read first in one scan leaves the same rows', async () => {
  await withHome(async (home) => {
    const child = home.file('a-child'); const parent = home.file('b-parent');
    await writeSession(child, childLines());
    await writeSession(parent, parentLines());
    const counts = await home.scan();
    const held = await home.held();
    assertRows(held, forkRows);
    assert.equal(tokensIn(held), FORK_TOKENS);
    assert.deepEqual([markedLines(held, parent, parentLines()), markedLines(held, child, childLines())], [RECORD_FIRST.parent, RECORD_FIRST.child]);
    assert.deepEqual(counts, [6, 0]);
    await assertSettled(home);
  });
});

test('FK2: the fork read first in one scan leaves the same rows, total first', async () => {
  await withHome(async (home) => {
    const child = home.file('a-child'); const parent = home.file('b-parent');
    await writeSession(child, childLines('total first'));
    await writeSession(parent, parentLines('total first'));
    await home.scan();
    const held = await home.held();
    assertRows(held, forkRows);
    assert.deepEqual([markedLines(held, parent, parentLines('total first')), markedLines(held, child, childLines('total first'))], [TOTAL_FIRST.parent, TOTAL_FIRST.child]);
    await assertSettled(home);
  });
});

test('FK2: the fork read in one scan and its parent in the next: five stored rows go, and each is counted once', async () => {
  await withHome(async (home) => {
    const child = home.file('child'); const parent = home.file('parent');
    await writeSession(child, childLines());
    assert.deepEqual(await home.scan(), [6, 0]);
    // Nothing covers the parent's totals yet, so they count.
    const alone = await home.held();
    assertRows(alone, [...byTotal.slice(0, 5), byResponse[5]!]);
    assert.deepEqual(markedLines(alone, child, childLines()), [3, 4, 5, 6, 7, 10]);
    await writeSession(parent, parentLines());
    const counts = await home.scan();
    const held = await home.held();
    assertRows(held, forkRows);
    assert.equal(tokensIn(held), FORK_TOKENS);
    assert.deepEqual([markedLines(held, parent, parentLines()), markedLines(held, child, childLines())], [RECORD_FIRST.parent, RECORD_FIRST.child]);
    assert.deepEqual(counts, [5, 5]);
    await assertSettled(home);
  });
});

const archived = (home: Home): string => path.join(home.codexHome, 'archived_sessions', 'rollout-parent.jsonl');
const afterTheRead: Array<[title: string, change: (home: Home, parent: string) => Promise<void>]> = [
  ['still in its place', async () => undefined],
  ['moved to the archive', (home, parent) => moveSession(parent, archived(home))],
  ['moved to the archive and compressed', (home, parent) => moveSession(parent, `${archived(home)}.zst`)],
  ['gone', (_, parent) => rm(parent)],
];
for (const [title, change] of afterTheRead) {
  test(`FK2: a fork read in a later scan than its parent adds its own response alone, the parent ${title}`, async () => {
    await withHome(async (home) => {
      const child = home.file('child'); const parent = home.file('parent');
      await writeSession(parent, parentLines());
      assert.deepEqual(await home.scan(), [5, 0]);
      await change(home, parent);
      await writeSession(child, childLines());
      const counts = await home.scan();
      const held = await home.held();
      assertRows(held, forkRows);
      assert.equal(tokensIn(held), FORK_TOKENS);
      assert.deepEqual([markedLines(held, parent, parentLines()), markedLines(held, child, childLines())], [RECORD_FIRST.parent, RECORD_FIRST.child]);
      assert.deepEqual(counts, [1, 0]);
      await assertSettled(home);
    });
  });
}

const generations = { parent: parentLines(), child: childLines(), grandchild: grandchildLines() };
type Generation = keyof typeof generations;
const familyOrders: Array<[title: string, scans: Generation[][]]> = [
  ['one scan, oldest first', [['parent', 'child', 'grandchild']]],
  ['one scan, youngest first', [['grandchild', 'child', 'parent']]],
  ['a scan each, oldest first', [['parent'], ['child'], ['grandchild']]],
  ['a scan each, youngest first', [['grandchild'], ['child'], ['parent']]],
];
for (const [title, scans] of familyOrders) {
  test(`FK2: a fork of a fork leaves each of the seven responses once, ${title}`, async () => {
    await withHome(async (home) => {
      const order = scans.flat();
      const fileOf = (name: Generation): string => home.file(`${order.indexOf(name)}-${name}`);
      for (const names of scans) {
        for (const name of names) await writeSession(fileOf(name), generations[name]);
        await home.scan();
      }
      const held = await home.held();
      assertRows(held, allRows);
      assert.equal(tokensIn(held), 7406);
      assert.deepEqual(order.map((name) => markedLines(held, fileOf(name), generations[name])), order.map((name) => RECORD_FIRST[name]));
      await assertSettled(home);
    });
  });
}

test('FK2: a copied total is the same total by its five figures, however its line spells them', async () => {
  await withHome(async (home) => {
    const respelt = childLines().map((line, index) => index >= 3 && index <= 7
      ? tokenCount(20, { total: withoutCacheWrite(summed(index - 2)), last: withoutCacheWrite(turn(index - 2)) }) : line);
    await writeSession(home.file('a-parent'), parentLines());
    await writeSession(home.file('b-child'), respelt);
    await home.scan();
    const held = await home.held();
    assertRows(held, forkRows);
    assert.deepEqual(markedLines(held, home.file('b-child'), respelt), RECORD_FIRST.child);
    await assertSettled(home);
  });
});

test("FK2: another machine's rows with the ids of covered totals stay", async () => {
  await withHome(async (home) => {
    await writeSession(home.file('child'), childLines());
    await home.scan();
    await home.inStore((store) => { store.database.run("UPDATE records SET machineId = 'machine-other'"); });
    const before = (await home.held()).records;
    assert.equal(before.length, 6);
    await writeSession(home.file('parent'), parentLines());
    await home.scan();
    assert.deepEqual((await home.held()).records.filter((row) => row.machineId === 'machine-other'), before);
  });
});

// ---------------------------------------------------------------------------------------------------------------- FK3

for (const parentFirst of [true, false]) {
  const read = parentFirst ? 'the parent read first' : 'the fork read first';
  const names = (home: Home): { parent: string; child: string } => ({ parent: home.file(parentFirst ? 'a' : 'b'), child: home.file(parentFirst ? 'b' : 'a') });

  test(`FK3: a fork in the newer history mode, which copies no totals, adds its own response, ${read}`, async () => {
    await withHome(async (home) => {
      const { parent, child } = names(home);
      await writeSession(parent, parentLines());
      await writeSession(child, newerChildLines());
      const counts = await home.scan();
      const held = await home.held();
      assertRows(held, forkRows);
      assert.equal(tokensIn(held), FORK_TOKENS);
      assert.deepEqual([markedLines(held, parent, parentLines()), markedLines(held, child, newerChildLines())], [RECORD_FIRST.parent, [2]]);
      assert.deepEqual(counts, [6, 0]);
      await assertSettled(home);
    });
  });

  for (const order of ['record first', 'total first'] as const) {
    test(`FK3: a person's own fork, with totals and records both copied, leaves each response once, ${order}, ${read}`, async () => {
      await withHome(async (home) => {
        const { parent, child } = names(home);
        await writeSession(parent, parentLines(order));
        await writeSession(child, personForkLines(order));
        await home.scan();
        const held = await home.held();
        assertRows(held, forkRows);
        assert.equal(tokensIn(held), FORK_TOKENS);
        // Every running total of either file is covered.
        const covered = new Set([...markedLines(held, parent, parentLines(order)).filter((line) => !marksFor(order).parent.includes(line)),
          ...markedLines(held, child, personForkLines(order)).filter((line) => (line - 3) % 2 !== (order === 'record first' ? 0 : 1) && line < 13)]);
        assert.deepEqual([...covered], []);
        await assertSettled(home);
      });
    });
  }

  for (const scans of [1, 2]) {
    test(`FK3: a session continued after a Codex update keeps its earlier totals once beside its fork, ${read}, in ${scans === 1 ? 'one scan' : 'two scans'}`, async () => {
      await withHome(async (home) => {
        const { parent, child } = names(home);
        const files: Array<[string, LoggedLine[]]> = [[parent, continuedLines()], [child, continuedForkLines()]];
        if (!parentFirst) files.reverse();
        for (const [index, [file, lines]] of files.entries()) {
          await writeSession(file, lines);
          if (scans === 2 || index === 1) await home.scan();
        }
        const held = await home.held();
        assertRows(held, continuedForkRows);
        assert.equal(tokensIn(held), 5280);
        // Totals 3 and 4 are covered in either file. Totals 1 and 2 are rows, and which file's line holds them is left open.
        assert.deepEqual(markedLines(held, parent, continuedLines()).filter((line) => line > 3), [5, 6]);
        assert.deepEqual(markedLines(held, child, continuedForkLines()).filter((line) => line > 4), [9]);
        await assertSettled(home);
      });
    });
  }
}

test('FK3: a total that stands before the first response record is not covered by the same total after it', async () => {
  await withHome(async (home) => {
    const lines = [...continuedLines(), total(8, 2)];
    await writeSession(home.file('continued'), lines);
    assert.deepEqual(await home.scan(), [4, 0]);
    const held = await home.held();
    assertRows(held, continuedRows);
    assert.deepEqual(markedLines(held, home.file('continued'), lines), [2, 3, 5, 6]);
    await assertSettled(home);
  });
});

// ---------------------------------------------------------------------------------------------------------------- FK4

const releasedRows = [...parentRows, ...byTotal.slice(0, 5), byResponse[5]!];

// The parent and the fork on disk, and the store as a scan of 0.2.0 leaves it: 11 rows.
async function plantFault(home: Home, parent = home.file('a-parent'), child = home.file('b-child')): Promise<{ parent: string; child: string }> {
  await writeSession(parent, leftForParent.lines);
  await writeSession(child, leftForChild.lines);
  await home.inStore((store) => plantReleasedStore(store, [{ target: parent, file: leftForParent }, { target: child, file: leftForChild }]));
  const held = await home.held();
  assertRows(held, releasedRows, 'the planted store is not the one 0.2.0 leaves');
  assert.equal(tokensIn(held), 11_622);
  return { parent, child };
}

for (const present of [true, false]) {
  test(`FK4: the first scan takes the five extra rows out of a store that 0.2.0 scanned, the files ${present ? 'present' : 'gone'}`, async () => {
    await withHome(async (home) => {
      const { parent, child } = await plantFault(home);
      const before = await home.held();
      if (!present) { await rm(parent); await rm(child); }
      const counts = await home.scan();
      const held = await home.held();
      assertRows(held, forkRows);
      assert.equal(tokensIn(held), FORK_TOKENS);
      assert.deepEqual(held.records, before.records.filter((row) => row.id.startsWith('codex:response:')), 'a right row changed');
      assert.deepEqual([markedLines(held, parent, parentLines()), markedLines(held, child, childLines())], [RECORD_FIRST.parent, RECORD_FIRST.child]);
      assert.deepEqual(counts, [0, 5]);
      await assertSettled(home);
    });
  });
}

test("FK4: another machine's rows in such a store stay", async () => {
  await withHome(async (home) => {
    await plantFault(home);
    await home.inStore((store) => { store.database.run("UPDATE records SET machineId = 'machine-other' WHERE id LIKE 'codex:delta:%'"); });
    const before = (await home.held()).records;
    assert.deepEqual(await home.scan(), [0, 0]);
    assert.deepEqual((await home.held()).records, before);
  });
});

const withoutFault = { 'a session continued after a Codex update': { file: leftForContinued, rows: continuedRows },
  'a fork whose parent was never read': { file: leftForChild, rows: [...byTotal.slice(0, 5), byResponse[5]!] } };
for (const [title, { file, rows }] of Object.entries(withoutFault)) {
  for (const present of [true, false]) {
    test(`FK4: a store of 0.2.0 without the fault loses no row: ${title}, the file ${present ? 'present' : 'gone'}`, async () => {
      await withHome(async (home) => {
        const target = home.file(file.name);
        await writeSession(target, file.lines);
        await home.inStore((store) => plantReleasedStore(store, [{ target, file }]));
        const before = await home.held();
        assertRows(before, rows);
        if (!present) await rm(target);
        assert.deepEqual(await home.scan(), [0, 0]);
        assert.deepEqual(await home.held(), before);
        await assertSettled(home);
      });
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------- FK5

// The grown file goes on from the old copy's last line with the response of that total, and one more response.
const oldCopy = [...opening(PARENT), total(2, 1), total(3, 2)];
const grown = [...oldCopy, response(4, 2), response(5, 3)];
const grownRows = [byTotal[0]!, byResponse[1]!, byResponse[2]!];
for (const oldFirst of [true, false]) {
  for (const scans of [1, 2]) {
    test(`FK5: a total that an old copy holds without its response counts once, the ${oldFirst ? 'old copy' : 'grown file'} read first, in ${scans === 1 ? 'one scan' : 'two scans'}`, async () => {
      await withHome(async (home) => {
        const oldFile = home.file(oldFirst ? 'a' : 'b'); const grownFile = home.file(oldFirst ? 'b' : 'a');
        const files: Array<[string, LoggedLine[]]> = [[oldFile, oldCopy], [grownFile, grown]];
        if (!oldFirst) files.reverse();
        const counts: Array<[number, number]> = [];
        for (const [index, [file, lines]] of files.entries()) {
          await writeSession(file, lines);
          if (scans === 2 || index === 1) counts.push(await home.scan());
        }
        const held = await home.held();
        assertRows(held, grownRows);
        assert.equal(tokensIn(held), 3162);
        const total2 = lineOffsets(grown)[3];
        assert.deepEqual(held.events.filter((event) => event.sourceOffset === total2).map((event) => Boolean(event.becameRecord)), [false, false]);
        assert.deepEqual(counts, scans === 1 ? [[3, 0]] : oldFirst ? [[2, 0], [2, 0]] : [[3, 0], [0, 0]]);
        await assertSettled(home);
      });
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------- FK6

const forgetRows = (store: Store): void => {
  store.database.run('DELETE FROM records');
  store.database.run('UPDATE rawEvents SET becameRecord = 0');
};

for (const parentFirst of [true, false]) {
  const read = `the ${parentFirst ? 'parent' : 'fork'} read first`;
  const files = (home: Home): { parent: string; child: string } => {
    const { one, other } = namesInHashOrder(home, parentFirst);
    return { parent: one, child: other };
  };

  test(`FK6: update with a later reader after a scan leaves a session and its fork at 6 rows, ${read}`, async () => {
    await withHome(async (home) => {
      const { parent, child } = files(home);
      await writeSession(parent, parentLines());
      await writeSession(child, childLines());
      await home.scan();
      const { reparse } = await home.update();
      assertRows(await home.held(), forkRows);
      assert.deepEqual([reparse.recordsAdded, reparse.recordsUpdated], [0, 0]);
      await assertSettled(home);
    });
  });

  // The rows and marks of a store whose covered totals are out already, as the right scan leaves them.
  test(`FK6: update with a later reader brings back no covered total that is out of the store, ${read}`, async () => {
    await withHome(async (home) => {
      const { parent, child } = files(home);
      await plantFault(home, parent, child);
      const covered = lineOffsets(childLines()).slice(3, 8);
      await home.inStore((store) => {
        store.database.run("DELETE FROM records WHERE id LIKE 'codex:delta:%'");
        for (const sourceOffset of covered) store.markNotRecord({ vendor: 'codex', sourceFile: hashValue(child), sourceOffset });
      });
      const before = await home.held();
      assertRows(before, forkRows);
      const { reparse } = await home.update();
      assertRows(await home.held(), forkRows);
      assert.deepEqual((await home.held()).records, before.records);
      assert.deepEqual([reparse.recordsAdded, reparse.recordsUpdated], [0, 0]);
    });
  });

  test(`FK6: update before the first scan of a store that 0.2.0 scanned, and then the scan, leave 6 rows, ${read}`, async () => {
    await withHome(async (home) => {
      const { parent, child } = files(home);
      await plantFault(home, parent, child);
      await home.update();
      // Whether update takes the extra rows out itself is open; it adds none.
      const allowed = new Set(releasedRows.map(([id]) => id));
      assert.deepEqual((await home.held()).records.map((row) => row.id).filter((id) => !allowed.has(id)), []);
      await home.scan();
      const held = await home.held();
      assertRows(held, forkRows);
      assert.equal(tokensIn(held), FORK_TOKENS);
      await assertSettled(home);
    });
  });

  test(`FK6: update makes the 6 rows from stored events alone, with rows and marks taken away, ${read}`, async () => {
    await withHome(async (home) => {
      const { parent, child } = files(home);
      await writeSession(parent, parentLines());
      await writeSession(child, childLines());
      await home.scan();
      await home.inStore(forgetRows);
      const { reparse } = await home.update();
      const held = await home.held();
      assertRows(held, forkRows);
      assert.equal(tokensIn(held), FORK_TOKENS);
      assert.deepEqual([markedLines(held, parent, parentLines()), markedLines(held, child, childLines())], [RECORD_FIRST.parent, RECORD_FIRST.child]);
      assert.equal(reparse.recordsAdded, 6);
      await assertSettled(home);
    });
  });

  test(`FK6: update leaves out an old copy's total whose grown file a later reader scanned already, the ${parentFirst ? 'old copy' : 'grown file'} read first`, async () => {
    await withHome(async (home) => {
      const { one: oldFile, other: grownFile } = namesInHashOrder(home, parentFirst);
      await writeSession(oldFile, oldCopy);
      await home.scan();
      await writeSession(grownFile, grown);
      await home.scan();
      await home.inStore((store) => { store.database.run("UPDATE rawEvents SET readerVersion = 'codex-3' WHERE sourceFile = ?", [hashValue(grownFile)]); });
      assertRows(await home.held(), grownRows);
      await home.update();
      assertRows(await home.held(), grownRows);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------- FK7

// Response 2 has the figures of the total before it, and a time that is none.
const damaged = ((): LoggedLine => {
  const { event, stored } = usageRecord(4, 'response-2', turn(2), PARENT);
  return { event: { ...event, timestamp: 'no time' }, stored: { ...stored, timestamp: 'no time' } };
})();
const damagedLines = [...oldCopy, damaged, response(5, 3)];
const damagedRows = [byTotal[0]!, byTotal[1]!, byResponse[2]!];

test('FK7: a response line without a valid time leaves its running total as a row, in a scan', async () => {
  await withHome(async (home) => {
    const file = home.file('damaged');
    await writeSession(file, damagedLines);
    assert.deepEqual(await home.scan(), [3, 0]);
    const held = await home.held();
    assertRows(held, damagedRows);
    assert.deepEqual(markedLines(held, file, damagedLines), [2, 3, 5]);
    await assertSettled(home);
  });
});

test('FK7: a response line without a valid time leaves its running total as a row, where the file grew between two scans', async () => {
  await withHome(async (home) => {
    const file = home.file('damaged');
    await writeSession(file, damagedLines.slice(0, 4));
    assert.deepEqual(await home.scan(), [2, 0]);
    await growSession(file, damagedLines.slice(4));
    assert.deepEqual(await home.scan(), [1, 0]);
    assertRows(await home.held(), damagedRows);
    await assertSettled(home);
  });
});

test('FK7: a response line without a valid time leaves its running total as a row, in a re-parse', async () => {
  await withHome(async (home) => {
    const file = home.file('damaged');
    await writeSession(file, damagedLines);
    await home.scan();
    await home.inStore(forgetRows);
    const { reparse } = await home.update();
    const held = await home.held();
    assertRows(held, damagedRows);
    assert.deepEqual(markedLines(held, file, damagedLines), [2, 3, 5]);
    assert.equal(reparse.recordsAdded, 3);
    await assertSettled(home);
  });
});
