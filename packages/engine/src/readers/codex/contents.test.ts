// Hygiene of what a scan and a re-parse do with the stored events of a log that was rewritten in place, where no criterion
// reaches: which events go, which file a row goes to, and a store that holds two contents of one file. Bound to no criterion.
import assert from 'node:assert/strict';
import { appendFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { hashValue, type Store } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { reparseRawEvents } from '../../update/index.js';
import { figures, fileText, growSession, lineOffsets, message, openMachineStore, responseId, sessionFile, sessionMeta, tokenCount, totalId, turnContext, usageRecord, withoutCacheWrite, writeSession,
  type LoggedLine } from './fixtures/growth.js';
import { scanCodex } from './read.js';
import { filesOfTwoContents } from './stored.js';

const session = 'session-contents';
const cwd = '/synthetic/project-contents';
// An older line leaves out cache_write_input_tokens, and the stored event does not: only the log line spells the row's id.
const use = [1, 2, 3].map((index) => withoutCacheWrite(figures(1000 * index, 100, 0, 100 * index, 0)));
const sum = [1, 3, 6].map((index) => withoutCacheWrite(figures(1000 * index, 100 * (index === 6 ? 3 : index === 3 ? 2 : 1), 0, 100 * index, 0)));
const meta = (at: number, forkedFrom?: string): LoggedLine => sessionMeta(at, { session, cwd, version: '0.150.0', ...(forkedFrom ? { forkedFrom } : {}) });
const turn = (at: number, index: number, before = index): LoggedLine[] => [turnContext(at, 'gpt-6-sol', cwd), message(at), tokenCount(at + 1, { total: sum[index]!, last: use[before]! })];
const id = (index: number): string => totalId(session, sum[index]!);
const parent = [meta(0), ...turn(1, 0), ...turn(3, 1)];
const fork = [meta(20, session), ...turn(21, 0), ...turn(23, 1)];
const shorter = (lines: LoggedLine[]): LoggedLine[] => lines.filter((line) => line.event.type !== 'response_item');

async function withHome(run: (home: { store: Store; file(name: string): string; scan(): ReturnType<typeof scanCodex>; root: string }) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const store = await openMachineStore(path.join(root, 'store'));
    try { await run({ store, root, file: (name) => sessionFile(codexHome, name), scan: () => scanCodex(store, { HOME: root, CODEX_HOME: codexHome }) }); } finally { await store.close(); }
  });
}
const offsetsIn = (store: Store, file: string): number[] => store.rawEvents().filter((event) => event.sourceFile === hashValue(file)).map((event) => event.sourceOffset);
const fileOf = (store: Store, row: string): string | undefined => store.records().find((record) => record.id === row)?.sourceFile;

test('the stored events of a rewritten log are those of its last content, a line that cannot be parsed too', async () => {
  await withHome(async ({ store, file, scan }) => {
    const [log, other] = [file('log'), file('other')];
    await writeSession(log, parent);
    await writeFile(other, `${fileText(fork)}not json\n`);
    await scan();
    const before = offsetsIn(store, other);
    const text = `not json\n${fileText(shorter(parent))}`;
    await writeFile(log, text);
    await scan();
    const wanted = text.split('\n').slice(0, -1).map((_, index, lines) => Buffer.byteLength(lines.slice(0, index).map((line) => `${line}\n`).join('')));
    assert.deepEqual(offsetsIn(store, log), wanted);
    assert.deepEqual(offsetsIn(store, other), before);
    assert.deepEqual(filesOfTwoContents(store), []);
    await writeFile(log, '');
    await scan();
    assert.deepEqual(offsetsIn(store, log), []);
    assert.deepEqual(store.recordIds(), [id(0), id(1)].sort());
  });
});

test('a row whose line a rewrite took goes to the line that a fork has of it, with the id it had', async () => {
  await withHome(async ({ store, file, scan }) => {
    await writeSession(file('1-parent'), parent);
    await writeSession(file('2-fork'), fork);
    await scan();
    assert.equal(fileOf(store, id(1)), hashValue(file('1-parent')));
    await writeSession(file('1-parent'), shorter(parent).slice(0, 3));
    assert.equal((await scan()).recordsAdded, 0);
    assert.deepEqual(store.recordIds(), [id(0), id(1)].sort());
    assert.equal(fileOf(store, id(1)), hashValue(file('2-fork')));
  });
});

test('the row of a line that stands further on after a rewrite goes with it, so that a fork read later adds none', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('1-parent');
    await writeSession(log, parent);
    await scan();
    await writeSession(log, [parent[0]!, message(0), message(0), ...parent.slice(1)]);
    await utimes(log, 1, 1);
    await scan();
    assert.ok(store.records().every((row) => offsetsIn(store, log).includes(row.sourceOffset)));
    await writeSession(file('2-fork'), fork);
    assert.equal((await scan()).recordsAdded, 0);
    assert.deepEqual(store.recordIds(), [id(0), id(1)].sort());
  });
});

test('a log that a rewrite left empty gives its rows to its fork, which grows without another one', async () => {
  await withHome(async ({ store, file, scan }) => {
    await writeSession(file('1-parent'), parent);
    await writeSession(file('2-fork'), fork);
    await scan();
    await writeFile(file('1-parent'), '');
    await scan();
    await growSession(file('2-fork'), turn(25, 2));
    assert.equal((await scan()).recordsAdded, 1);
    assert.deepEqual(store.recordIds(), [id(0), id(1), id(2)].sort());
    assert.deepEqual(new Set(store.records().map((row) => row.sourceFile)), new Set([hashValue(file('2-fork'))]));
  });
});

test('a row that stays from an earlier content is not taken for the row of the line that has its place now', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, [meta(0), ...parent]);
    await scan();
    // The second turn is another one, at the same place.
    await writeSession(log, [meta(0), ...parent.slice(0, 4), ...turn(5, 2, 2)]);
    await utimes(log, 1, 1);
    await scan();
    assert.deepEqual(store.recordIds(), [id(0), id(1), id(2)].sort());
    await growSession(log, [usageRecord(7, 'response-3', use[2]!, session)]);
    await scan();
    assert.deepEqual(store.recordIds(), [id(0), id(1), responseId('response-3')].sort());
  });
});

// Makes a store what 0.2.0 leaves of it after a log was rewritten: the events of the new content among those of the first.
async function rewriteAsReleased(store: Store, root: string, log: string, lines: LoggedLine[]): Promise<void> {
  const other = await openMachineStore(path.join(root, 'other-store'));
  try {
    await writeSession(log, lines);
    await scanCodex(other, { HOME: root, CODEX_HOME: path.join(root, 'codex') });
    for (const event of other.rawEvents()) if (event.sourceFile === hashValue(log)) store.insertRawEvent(event);
    store.putCursor(other.getCursor(hashValue(log))!);
  } finally { await other.close(); }
  store.database.run("DELETE FROM meta WHERE key = 'codexSessionCopies'");
}

test('a file of two contents that is gone keeps its rows and gives none to a fork, in a scan and in a re-parse', async () => {
  for (const reparsed of [false, true]) {
    await withHome(async ({ store, root, file, scan }) => {
      const [log, other] = [file('1-parent'), file('2-fork')];
      await writeSession(log, parent);
      await writeSession(other, fork);
      await scan();
      await rewriteAsReleased(store, root, log, shorter(parent));
      assert.deepEqual(filesOfTwoContents(store), [hashValue(log)]);
      await rm(log);
      const rows = store.records();
      if (reparsed) {
        store.database.run('UPDATE rawEvents SET becameRecord = 0 WHERE sourceFile = ?', [hashValue(log)]);
        await reparseRawEvents(store, { claude: 'claude-2', codex: 'codex-3', cursor: 'cursor-1' });
        assert.deepEqual(store.records(), rows);
      }
      const { recordsAdded, recordsUpdated } = await scan();
      assert.deepEqual([recordsAdded, recordsUpdated], [0, 0]);
      assert.deepEqual(store.records(), rows);
      // It is told apart as soon as a scan finds the file again.
      await writeSession(log, shorter(parent));
      await scan();
      assert.deepEqual(filesOfTwoContents(store), []);
      assert.deepEqual(store.recordIds(), [id(0), id(1)].sort());
    });
  }
});

test('a log that grew, and one whose lines a re-parse wrote again, hold one content', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, parent);
    await scan();
    await growSession(log, turn(5, 2, 2));
    await scan();
    store.database.run('DELETE FROM records');
    store.database.run('UPDATE rawEvents SET becameRecord = 0');
    const { recordsAdded } = await reparseRawEvents(store, { claude: 'claude-2', codex: 'codex-3', cursor: 'cursor-1' });
    assert.equal(recordsAdded, 3);
    assert.deepEqual(filesOfTwoContents(store), []);
  });
});

// ------------------------------------------------------------------------ A rewrite that its size and time do not tell from growth

// Every line with a field that the store does not hold, so that it is longer and says the same.
const longerBy = (lines: LoggedLine[], length: (index: number) => number): LoggedLine[] =>
  lines.map(({ event, stored }, index) => ({ stored, event: length(index) > 0 ? { ...event, filler: 'x'.repeat(length(index)) } : event }));
const twoLines = [...parent, meta(4), ...turn(5, 2, 2)];

test('a log of which only the last line became longer is read from its start, and leaves no part of a line behind', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, parent);
    await scan();
    const before = store.rawEvents();
    await writeSession(log, longerBy(parent, (index) => index === parent.length - 1 ? 90 : 0));
    const { filesReRead, unparsedLines, recordsAdded, unknownEvents } = await scan();
    assert.deepEqual([filesReRead, unparsedLines, recordsAdded, unknownEvents], [1, 0, 0, 0]);
    assert.deepEqual(store.rawEvents(), before);
  });
});

test('a log that lost its last turn to longer lines without usage is read from its start', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, parent);
    await scan();
    // A line without usage fills the place of the last turn to the byte.
    const kept = parent.slice(0, 4);
    const space = Buffer.byteLength(fileText(parent)) - Buffer.byteLength(fileText([...kept, message(5)])) - ',"filler":""'.length;
    const last = [...kept, ...longerBy([message(5)], () => space), ...turn(6, 2)];
    await writeSession(log, last);
    assert.equal((await scan()).filesReRead, 1);
    assert.deepEqual(offsetsIn(store, log), lineOffsets(last));
  });
});

test('a rewritten log whose old end falls inside a line counts and stores each line that cannot be parsed once', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, twoLines);
    await scan();
    const text = `${fileText(longerBy(twoLines, () => 150))}not json\n`;
    await writeFile(log, text);
    assert.equal((await scan()).unparsedLines, 1);
    assert.equal(offsetsIn(store, log).length, twoLines.length + 1);
    assert.deepEqual(store.recordIds(), [id(0), id(1), id(2)].sort());
    assert.equal((await scan()).cursorsAdvanced, 0);
  });
});

test('a log on the list to read again that was rewritten longer keeps no line of its earlier content', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, twoLines);
    await scan();
    store.database.run("UPDATE meta SET value = ? WHERE key = 'codexFilesToReadAgain'", [JSON.stringify([hashValue(log)])]);
    const last = longerBy(twoLines, () => 150);
    await writeSession(log, last);
    assert.equal((await scan()).filesReRead, 1);
    assert.deepEqual(offsetsIn(store, log), lineOffsets(last));
    assert.deepEqual(store.recordIds(), [id(0), id(1), id(2)].sort());
  });
});

test('a log that grew after a line of bytes that are no text, or after a read that failed part-way, is read on', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, parent.slice(0, 4));
    const noText = Buffer.from([0x7b, 0xe2, 0x82, 0x0a, 0x22, 0xff, 0x22, 0x0a]);
    await appendFile(log, noText);
    await growSession(log, parent.slice(4));
    await scan();
    // Two scans one after the other with such lines alone, and a line in the next one that is stored right again.
    for (let run = 0; run < 2; run += 1) { await appendFile(log, noText); await scan(); }
    // What an earlier version left of a read that failed: a line past the position that could not be parsed.
    const failed = store.rawEvents().find((event) => event.eventKind === 'unknown')!;
    store.insertRawEvent({ ...failed, sourceOffset: 1_000_000 });
    for (const [at, index] of [[5, 2], [7, 0]] as const) {
      await growSession(log, turn(at, index));
      const { filesReRead, recordsAdded } = await scan();
      assert.deepEqual([filesReRead, recordsAdded], [0, 1]);
    }
  });
});

test('a store that holds the first content of a log and the end of a longer one gets no row for a total that comes back', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, twoLines);
    await scan();
    const rows = store.records();
    // An earlier version read the rewritten log on from its old position, and its rows were there already.
    const last = longerBy(twoLines, () => 400);
    const end = Buffer.byteLength(fileText(twoLines));
    const events = store.rawEvents();
    for (const [index, offset] of lineOffsets(last).entries()) {
      if (offset >= end) store.insertRawEvent({ ...events[index]!, sourceOffset: offset });
    }
    assert.equal(store.rawEvents().filter((event) => event.sourceOffset >= end && event.eventKind === 'event_msg/token_count').length, 2);
    await writeSession(log, last);
    const { size, mtimeMs } = await stat(log);
    store.putCursor({ ...store.getCursor(hashValue(log))!, size, byteOffset: size, mtime: mtimeMs });
    store.database.run("DELETE FROM meta WHERE key = 'codexSessionCopies'");
    for (let run = 0; run < 2; run += 1) {
      assert.equal((await scan()).recordsAdded, 0);
      assert.deepEqual(store.records(), rows);
    }
  });
});

// Each total in another spelling of the same length: its line keeps its place, and the store holds the same of it.
const reversed = (lines: LoggedLine[]): LoggedLine[] => lines.map((line) => {
  const { info, ...payload } = line.event.payload as { info?: { total_token_usage: object } };
  return info ? { ...line, event: { ...line.event, payload: { ...payload, info: { ...info, total_token_usage: Object.fromEntries(Object.entries(info.total_token_usage).reverse()) } } } } : line;
});

test('a total that comes back in a log that a scan has just read keeps a row of its own, whatever its spelling', async () => {
  await withHome(async ({ store, file, scan }) => {
    const log = file('log');
    await writeSession(log, twoLines);
    await scan();
    await writeSession(log, [...reversed(twoLines), ...turn(7, 0)]);
    assert.deepEqual([(await scan()).filesReRead, store.recordIds().length], [0, 4]);
    await scan();
    assert.equal(store.recordIds().length, 4);
  });
});

test('a log rewritten with its totals spelt another way keeps one row for each use, one that came back too', async () => {
  const spelt = (lines: LoggedLine[], length: number): LoggedLine[] => longerBy(lines, () => length).map((line) => {
    const { info, ...payload } = line.event.payload as { info?: { total_token_usage: object } };
    return info ? { ...line, event: { ...line.event, payload: { ...payload, info: { ...info, total_token_usage: { ...info.total_token_usage, cache_write_input_tokens: 0 } } } } } : line;
  });
  await withHome(async ({ store, file, scan }) => {
    const [once, again] = [file('once'), file('again')];
    await writeSession(once, parent);
    await scan();
    await writeSession(once, spelt(parent, 150));
    await scan();
    assert.equal(store.recordIds().length, 2);
    await rm(once);
    // The first total in the newer spelling, and after a restart in the older one: both rows have a plain id.
    const lines = [sessionMeta(30, { session: 'session-again', cwd, version: '0.150.0' }), ...spelt(turn(31, 0), 0), ...spelt(turn(33, 1), 0), ...turn(35, 0)];
    await writeSession(again, lines);
    await scan();
    assert.equal(store.recordIds().length, 5);
    await writeSession(again, longerBy(lines, () => 150));
    await scan();
    assert.equal(store.recordIds().length, 5);
    // The first two in a third spelling, and the one that came back as it was.
    await writeSession(again, longerBy([...reversed(lines.slice(0, 7)), ...lines.slice(7)], () => 400));
    await scan();
    assert.equal(store.recordIds().length, 5);
  });
});
