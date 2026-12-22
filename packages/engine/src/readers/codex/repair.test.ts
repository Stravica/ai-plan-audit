// Hygiene tests of the repair and of the grown-file read: a stop halfway, the cost of a row that cannot be placed, and
// what reading a file's start again must not count. They are bound to no criterion.
import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { hashValue, storeDigest, type Store } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import {
  figures, growSession, openMachineStore, plantWrongStore, responseId, sessionFile, sessionMeta, storedEvents, storedRecord, tokenCount,
  totalId, turnContext, usageRecord, wrongFiles, writeSession, type WrongFile,
} from './fixtures/growth.js';
import { scanCodex } from './read.js';

const cwd = '/synthetic/project-repair';
const session = 'session-repair';
const usage = figures(400, 100, 0, 30, 3);

async function withStore(run: (store: Store, codexHome: string, scan: () => ReturnType<typeof scanCodex>) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const store = await openMachineStore(path.join(root, 'store'));
    const codexHome = path.join(root, 'codex');
    try { await run(store, codexHome, () => scanCodex(store, { CODEX_HOME: codexHome })); } finally { await store.close(); }
  });
}

test('a scan that stops at any write of a repair and a grown file leaves the store as it was', async () => {
  await withStore(async (store, codexHome, scan) => {
    const wrong = sessionFile(codexHome, 'wrong');
    await writeSession(wrong, wrongFiles.bothKinds.lines);
    await plantWrongStore(store, wrong, wrongFiles.bothKinds);
    const grown = sessionFile(codexHome, 'grown');
    await writeSession(grown, [sessionMeta(20, { session, cwd, version: '0.166.0' }), tokenCount(21, { total: usage, last: usage })]);
    await scan();
    await plantWrongStore(store, wrong, wrongFiles.bothKinds);
    await growSession(grown, [usageRecord(22, 'response-grown', usage)]);
    const before = storeDigest(store);
    const run = store.database.run.bind(store.database);
    let stops = 0;
    for (let stopAt = 1; ; stopAt += 1) {
      let writes = 0;
      store.database.run = (sql, params) => {
        writes += 1;
        if (writes === stopAt) throw new Error('stopped halfway');
        return run(sql, params);
      };
      let stopped = false;
      try { await store.transaction(scan); } catch (error) {
        assert.equal((error as Error).message, 'stopped halfway');
        stopped = true;
      } finally { store.database.run = run; }
      if (!stopped) break;
      stops += 1;
      assert.equal(storeDigest(store), before, `stopped at write ${stopAt}`);
    }
    assert.ok(stops > 5, `${stops} stops`);
    assert.notEqual(storeDigest(store), before);
    assert.deepEqual(store.records().filter((row) => row.sessionId === 'unknown'), []);
  });
});

test('a row that cannot be placed has its raw events read once, and again only when its file grows', async () => {
  await withStore(async (store, codexHome, scan) => {
    const stuck: WrongFile = { name: 'no session', version: 'unknown', wrongFrom: 0, right: [], readings: [], counted: [300, 100, 30],
      lines: [turnContext(1, 'gpt-5', cwd), usageRecord(2, 'response-stuck', usage)],
      wrong: [{ line: 1, id: responseId('response-stuck'), tokens: usage, session: 'unknown', cwd, model: 'gpt-5' }] };
    const target = sessionFile(codexHome, 'stuck');
    await writeSession(target, stuck.lines);
    await plantWrongStore(store, target, stuck);
    const iterate = store.database.iterate.bind(store.database);
    let walks = 0;
    store.database.iterate = <T extends object>(sql: string, params?: Parameters<typeof iterate>[1]) => {
      if (sql.includes('FROM rawEvents')) walks += 1;
      return iterate<T>(sql, params);
    };
    const walksOf = async (): Promise<number> => { walks = 0; await scan(); return walks; };
    assert.equal(await walksOf(), 1);
    assert.equal(await walksOf(), 0);
    await growSession(target, [turnContext(3, 'gpt-5', cwd)]);
    assert.equal(await walksOf(), 1);
    assert.equal(await walksOf(), 0);
    assert.equal(store.records()[0]?.sessionId, 'unknown');
  });
});

test('the start of a grown file is read for its state only: nothing in it is counted a second time', async () => {
  await withStore(async (store, codexHome, scan) => {
    const target = sessionFile(codexHome, 'counted');
    await writeSession(target, [sessionMeta(1, { session, cwd, version: '0.166.0' })]);
    await appendFile(target, 'not json\n{"timestamp":"2026-11-14T10:02:00.000Z","type":"made_up_kind","payload":{}}\n');
    const first = await scan();
    assert.deepEqual([first.unparsedLines, first.unknownEvents, first.versions], [1, 1, ['0.166.0']]);
    await growSession(target, [usageRecord(3, 'response-counted', usage)]);
    const second = await scan();
    assert.deepEqual([second.recordsAdded, second.recordsUpdated, second.unparsedLines, second.unknownEvents, second.filesReRead, second.versions],
      [1, 0, 0, 0, 0, []]);
    assert.equal(store.records()[0]?.sessionId, session);
    assert.equal(store.rawEvents().length, 4);
  });
});

test('one response logged as a running total and then a record counts once, whichever of its rows was the wrong one', async () => {
  const lines = [sessionMeta(1, { session, cwd, version: '0.166.0' }), turnContext(2, 'gpt-5', cwd),
    tokenCount(3, { total: usage, last: usage }), usageRecord(4, 'response-pair', usage)];
  const known = { session, cwd, model: 'gpt-5' };
  const record = { line: 3, id: responseId('response-pair'), tokens: usage };
  for (const totalIsWrong of [true, false]) {
    await withStore(async (store, codexHome, scan) => {
      const file: WrongFile = { name: 'pair', version: '0.166.0', wrongFrom: totalIsWrong ? 2 : 3, lines, readings: [], counted: [300, 100, 30],
        right: totalIsWrong ? [] : [{ line: 2, id: totalId(session, usage), tokens: usage, ...known }],
        wrong: [...totalIsWrong ? [{ line: 2, id: totalId('unknown', usage), tokens: usage, session: 'unknown' }] : [], { ...record, session: 'unknown' }] };
      const target = sessionFile(codexHome, 'pair');
      await writeSession(target, lines);
      await plantWrongStore(store, target, file);
      await scan();
      assert.deepEqual(store.records().map((row) => ({ ...row })), [storedRecord({ ...record, ...known }, file, hashValue(target), store.machineId)]);
      assert.deepEqual(store.rawEvents().map((event) => Boolean(event.becameRecord)), [false, false, false, true]);
    });
  }
});

test('a wrong record whose own line names its session is placed by it, with no session_meta before it', async () => {
  await withStore(async (store, codexHome, scan) => {
    const file: WrongFile = { name: 'own session', version: 'unknown', wrongFrom: 0, right: [], readings: [], counted: [300, 100, 30],
      lines: [usageRecord(2, 'response-own', usage, session)],
      wrong: [{ line: 0, id: responseId('response-own'), tokens: usage, session: 'unknown' }] };
    const target = sessionFile(codexHome, 'own');
    await writeSession(target, file.lines);
    await plantWrongStore(store, target, file);
    const events = storedEvents(file, hashValue(target));
    await scan();
    assert.deepEqual(store.records().map((row) => [row.id, row.sessionId, row.accountId, row.model]), [[responseId('response-own'), session, null, null]]);
    assert.equal(store.rawEvents().length, events.length);
  });
});
