// Hygiene of the rule for running totals where no criterion reaches: two sub-agents of one session, neither a copy of the
// other, whose first totals are the same row, and what a scan keeps of the files that can be copies. Bound to no criterion.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { hashValue, type Store } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { reparseRawEvents } from '../../update/index.js';
import { figures, growSession, minute, openMachineStore, responseId, sessionFile, sessionMeta, tokenCount, totalId, turnContext, usageRecord, withoutCacheWrite, writeSession,
  type Figures, type LoggedLine } from './fixtures/growth.js';
import { childLines, parentLines } from './fixtures/forks.js';
import { scanCodex } from './read.js';

const session = 'session-totals';
const cwd = '/synthetic/project-totals';
const one = figures(1000, 100, 0, 100, 0);
const opening = (at: number, usage: Figures = one): LoggedLine[] => [sessionMeta(at, { session, cwd, version: '0.150.0' }), turnContext(at + 1, 'gpt-6-sol', cwd), tokenCount(at + 2, { total: usage, last: usage })];
const answered = [...opening(0), usageRecord(3, 'response-1', one, session)];
const alone = opening(20);
const wanted = [responseId('response-1'), totalId(session, one)].sort();
const mark = (store: Store): string | undefined => store.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'codexSessionCopies'")?.value;

async function withHome(run: (store: Store, file: (name: string) => string, scan: () => ReturnType<typeof scanCodex>) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const store = await openMachineStore(path.join(root, 'store'));
    try { await run(store, (name) => sessionFile(codexHome, name), () => scanCodex(store, { HOME: root, CODEX_HOME: codexHome })); } finally { await store.close(); }
  });
}

for (const [first, second] of [['answered', 'alone'], ['alone', 'answered']] as const) {
  test(`a response takes the place of its own file's total alone, ${first} read first`, async () => {
    await withHome(async (store, file, scan) => {
      await writeSession(file(`1-${first}`), first === 'answered' ? answered : alone);
      await writeSession(file(`2-${second}`), second === 'answered' ? answered : alone);
      assert.equal((await scan()).recordsAdded, 2);
      assert.deepEqual(store.recordIds(), wanted);
      store.database.run('DELETE FROM records');
      store.database.run('UPDATE rawEvents SET becameRecord = 0');
      await reparseRawEvents(store, { claude: 'claude-2', codex: 'codex-3', cursor: 'cursor-1' });
      assert.deepEqual(store.recordIds(), wanted);
    });
  });
}

test("a response read in a later scan gives the row back to the other file's total", async () => {
  await withHome(async (store, file, scan) => {
    await writeSession(file('1-answered'), answered.slice(0, 3));
    await writeSession(file('2-alone'), alone);
    assert.equal((await scan()).recordsAdded, 1);
    await growSession(file('1-answered'), answered.slice(3));
    assert.equal((await scan()).recordsAdded, 1);
    assert.deepEqual(store.recordIds(), wanted);
  });
});

test('files that are no copies are not kept as such, and a grown one writes no mark', async () => {
  await withHome(async (store, file, scan) => {
    await writeSession(file('1-answered'), answered);
    await scan();
    assert.equal(mark(store), '[]');
    await growSession(file('1-answered'), [turnContext(5, 'gpt-6-sol', cwd), usageRecord(6, 'response-2', figures(2000, 0, 0, 10, 0), session)]);
    await scan();
    assert.equal(mark(store), '[]');
  });
});

test('a row given back keeps the id that its log line spells, and goes when that file has its response too', async () => {
  // An older line leaves out cache_write_input_tokens, and the stored event does not.
  const older = withoutCacheWrite(one);
  await withHome(async (store, file, scan) => {
    await writeSession(file('1-first'), opening(0, older));
    await writeSession(file('2-second'), opening(20, older));
    await scan();
    await growSession(file('1-first'), [usageRecord(3, 'response-1', older, session)]);
    await scan();
    assert.deepEqual(store.recordIds(), [responseId('response-1'), totalId(session, older)].sort());
    await growSession(file('2-second'), [usageRecord(23, 'response-2', older, session)]);
    await scan();
    assert.deepEqual(store.recordIds(), [responseId('response-1'), responseId('response-2')]);
  });
});

test('a store without the mark learns which files that are no copies share a row', async () => {
  await withHome(async (store, file, scan) => {
    await writeSession(file('1-later'), alone);
    await writeSession(file('2-earlier'), opening(0));
    await scan();
    // An earlier version gave the row to the later line and kept no mark.
    const row = store.records()[0]!;
    store.removeRecord(row.id);
    store.upsertRecord({ ...row, at: minute(22), sourceFile: hashValue(file('1-later')) });
    store.database.run("DELETE FROM meta WHERE key = 'codexSessionCopies'");
    const upgraded = await scan();
    assert.deepEqual([upgraded.recordsAdded, upgraded.recordsUpdated], [0, 1]);
    assert.deepEqual(store.records().map(({ at, sourceFile }) => [at, sourceFile]), [[minute(2), hashValue(file('2-earlier'))]]);
    await growSession(file('2-earlier'), [usageRecord(3, 'response-1', one, session)]);
    await scan();
    assert.deepEqual(store.recordIds(), wanted);
  });
});

test('the scan after one that was stopped part-way takes out what that one left', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex'); const env = { HOME: root, CODEX_HOME: codexHome };
    const store = await openMachineStore(path.join(root, 'store'));
    try {
      await writeSession(sessionFile(codexHome, '2-parent'), parentLines());
      await scanCodex(store, env);
      await writeSession(sessionFile(codexHome, '1-child'), childLines());
      const stopped: Store = { ...store, putCursor: (cursor) => { store.putCursor(cursor); throw new Error('stopped'); } };
      await assert.rejects(scanCodex(stopped, env), /stopped/);
      assert.equal(mark(store), undefined);
      await scanCodex(store, env);
      assert.deepEqual(store.recordIds(), [1, 2, 3, 4, 5, 6].map((index) => responseId(`response-${index}`)));
      assert.notEqual(mark(store), undefined);
    } finally { await store.close(); }
  });
});

test('a total whose own response is damaged stays a row beside a fork, though an earlier response has its figures', async () => {
  const two = figures(3000, 300, 0, 300, 0); const next = figures(2000, 200, 0, 200, 0);
  const damaged = usageRecord(7, 'response-3', one, session);
  const parent = [...answered, turnContext(4, 'gpt-6-sol', cwd), tokenCount(5, { total: two, last: next }), usageRecord(6, 'response-2', next, session),
    turnContext(7, 'gpt-6-sol', cwd), { ...damaged, event: { ...damaged.event, timestamp: 'no time' } }, tokenCount(8, { total: one, last: one })];
  const fork = [sessionMeta(20, { session, cwd, version: '0.155.0', forkedFrom: session }), turnContext(20, 'gpt-6-sol', cwd),
    tokenCount(20, { total: one, last: one }), tokenCount(20, { total: two, last: next }), tokenCount(20, { total: one, last: one })];
  const rows = [responseId('response-1'), responseId('response-2'), `${totalId(session, one)}:2`].sort();
  await withHome(async (store, file, scan) => {
    await writeSession(file('1-parent'), parent);
    await scan();
    assert.deepEqual(store.recordIds(), rows);
    await writeSession(file('2-fork'), fork);
    await scan();
    assert.deepEqual(store.recordIds(), rows);
  });
});

test('a copy that had no usage yet when the grown file was read is known as a copy once it has some', async () => {
  await withHome(async (store, file, scan) => {
    await writeSession(file('1-copy'), answered.slice(0, 2));
    await scan();
    await writeSession(file('2-grown'), answered);
    await scan();
    await growSession(file('1-copy'), answered.slice(2, 3));
    const { recordsAdded, recordsUpdated } = await scan();
    assert.deepEqual([recordsAdded, recordsUpdated], [0, 0]);
    assert.deepEqual(store.recordIds(), [responseId('response-1')]);
  });
});

test('a store without the mark finds the file that shares a row with two copies', async () => {
  const older = withoutCacheWrite(one);
  await withHome(async (store, file, scan) => {
    await writeSession(file('1-first'), opening(0, older));
    await writeSession(file('2-other'), opening(20, older));
    await writeSession(file('3-copy-of-other'), opening(20, older));
    await scan();
    store.database.run("DELETE FROM meta WHERE key = 'codexSessionCopies'");
    const { recordsAdded, recordsUpdated } = await scan();
    assert.deepEqual([recordsAdded, recordsUpdated], [0, 0]);
    assert.deepEqual(store.recordIds(), [totalId(session, older)]);
  });
});
