// Hygiene tests of the reading rules of 0.2.0 where no criterion reaches: a re-parse of stored events gives the rows a scan
// gives, a lost row comes back from a file that has moved, and a stop at any write undoes the whole. Bound to no criterion.
import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../../store/database.js';
import { hashValue, storeDigest, type Store, type StoreRecord } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { reparseRawEvents } from '../../update/index.js';
import { scanClaude } from '../claude/read.js';
import {
  figures, minute, openMachineStore, plantWrongStore, responseId, sessionFile, sessionMeta, settings, tokenCount, totalId, turnContext, usageRecord,
  writeSession, type Figures, type LoggedLine, type StoredRow, type WrongFile,
} from './fixtures/growth.js';
import { scanCodex } from './read.js';

const cwd = '/synthetic/project-mend';
const model = 'gpt-6-sol';
const opening = (session: string): LoggedLine[] => [sessionMeta(0, { session, cwd, account: 'account-mend', version: '0.166.0' }), turnContext(1, model, cwd)];
const high = figures(400, 100, 50, 30, 3); const low = figures(100, 20, 0, 10, 1); const rise = figures(300, 80, 50, 20, 2);
const turn = (index: number): Figures => figures(1000, 100 * index, 40, 100, 0);
const summed = (upTo: number): Figures => figures(1000 * upTo, 50 * upTo * (upTo + 1), 40 * upTo, 100 * upTo, 0);

const sessions: Record<string, LoggedLine[]> = {
  pair: [...opening('pair'), tokenCount(2, { total: summed(1), last: turn(1) }), tokenCount(3, { total: summed(2), last: turn(2) }),
    usageRecord(4, 'response-pair', turn(2), 'pair'), usageRecord(5, 'response-next', turn(3), 'pair'), tokenCount(6, { total: summed(3), last: turn(3) })],
  back: [...opening('back'), tokenCount(2, { total: high }), tokenCount(3, { total: low }), tokenCount(4, { total: high }), tokenCount(5, { total: high })],
  tier: [...opening('tier'), settings(2, model, 'flex'), usageRecord(3, 'response-flex', turn(1), 'tier'), settings(4, model, 'priority'),
    usageRecord(5, 'response-fast', turn(2), 'tier'), settings(6, model, 'made-up-tier'), usageRecord(7, 'response-made-up', turn(3), 'tier')],
};

async function withStore(run: (store: Store, root: string, codexHome: string) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const store = await openMachineStore(path.join(root, 'store'));
    try { await run(store, root, path.join(root, 'codex')); } finally { await store.close(); }
  });
}
const byId = (rows: StoreRecord[]): StoreRecord[] => [...rows].sort((left, right) => left.id.localeCompare(right.id));

test('a re-parse of stored Codex and Claude events gives the rows that a scan of their files gives', async () => {
  await withStore(async (store, root, codexHome) => {
    for (const [name, lines] of Object.entries(sessions)) await writeSession(sessionFile(codexHome, name), lines);
    const claudeHome = path.join(root, 'claude');
    await mkdir(path.join(claudeHome, 'projects', 'one'), { recursive: true });
    await writeFile(path.join(claudeHome, 'projects', 'one', 'session.jsonl'), `${JSON.stringify({ type: 'assistant', uuid: 'uuid-fast', sessionId: 'claude-fast', requestId: 'request-fast',
      timestamp: minute(1), version: '2.1.355', message: { id: 'message-fast', role: 'assistant', model: 'claude-opus-4-8', content: [],
        usage: { input_tokens: 10, output_tokens: 5, service_tier: 'standard', speed: 'fast' } } })}\n`);
    await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
    await scanClaude(store, { HOME: root, CLAUDE_CONFIG_DIR: claudeHome });
    const scanned = byId(store.records());
    assert.deepEqual(scanned.filter((row) => row.tierName).map((row) => [row.id, row.tier, row.tierName]),
      [[responseId('response-flex'), 'standard', 'flex'], [responseId('response-made-up'), 'standard', 'made-up-tier']]);
    assert.equal(scanned.length, 10);
    store.database.run("UPDATE rawEvents SET becameRecord = 0, readerVersion = vendor || '-1'");
    store.database.run('DELETE FROM records');
    const result = await reparseRawEvents(store);
    assert.deepEqual(byId(store.records()), scanned);
    assert.equal(result.recordsAdded, scanned.length);
  });
});

test('a re-parse takes away the running total that a newly read first per-response record counts', async () => {
  await withStore(async (store, root, codexHome) => {
    await writeSession(sessionFile(codexHome, 'pair'), sessions.pair!);
    await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
    const scanned = byId(store.records());
    const row = scanned.find((item) => item.id === responseId('response-pair'))!;
    const event = store.rawEvents().find((item) => item.eventKind === 'event_msg/token_count' && item.sourceOffset < row.sourceOffset && !item.becameRecord)!;
    store.upsertRecord({ ...row, id: totalId('pair', summed(2)), sourceOffset: event.sourceOffset });
    store.insertRawEvent({ ...event, becameRecord: true });
    store.removeRecord(row.id);
    store.database.run("UPDATE rawEvents SET becameRecord = 0, readerVersion = 'codex-1' WHERE sourceOffset = ?", [row.sourceOffset]);
    await reparseRawEvents(store);
    assert.deepEqual(byId(store.records()), scanned);
  });
});

test('a tier word in the file stands over the log database, whether it is known or not', async () => {
  await withStore(async (store, root, codexHome) => {
    await writeSession(sessionFile(codexHome, 'tier'), sessions.tier!);
    const logs = await openDatabase({ file: path.join(codexHome, 'logs_2.sqlite'), readonly: false });
    logs.exec("CREATE TABLE logs (thread_id TEXT, service_tier TEXT); INSERT INTO logs VALUES ('tier', 'priority')");
    await logs.close();
    await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
    assert.deepEqual(store.records().map((row) => [row.tier, row.tierName ?? null]), [['standard', 'flex'], ['fast', null], ['standard', 'made-up-tier']]);
  });
});

// What an earlier build left for a session that began on running totals, and for one whose total came back.
const stored = (name: string, right: Array<Pick<StoredRow, 'line' | 'id' | 'tokens'>>): WrongFile => ({ name, version: '0.166.0', lines: sessions[name]!,
  wrongFrom: sessions[name]!.length, wrong: [], readings: [], counted: [0, 0, 0], right: right.map((row) => ({ ...row, session: name, cwd, account: 'account-mend', model })) });
const older = [stored('pair', [{ line: 4, id: responseId('response-pair'), tokens: turn(2) }, { line: 5, id: responseId('response-next'), tokens: turn(3) }]),
  stored('back', [{ line: 3, id: totalId('back', low), tokens: low }, { line: 4, id: totalId('back', high), tokens: rise }])];

async function plantOlder(store: Store, codexHome: string): Promise<void> {
  for (const file of older) {
    const target = sessionFile(codexHome, file.name);
    await writeSession(target, file.lines);
    await plantWrongStore(store, target, file);
  }
}
const counted = (store: Store): unknown[] => byId(store.records()).map((row) => [row.id, row.at, row.inputTokens, row.cacheReadTokens, row.cacheWrite5mTokens, row.outputTokens]);

async function clean(): Promise<unknown[]> {
  let rows: unknown[] = [];
  await withStore(async (store, root, codexHome) => {
    for (const file of older) await writeSession(sessionFile(codexHome, file.name), file.lines);
    await scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
    rows = counted(store);
  });
  return rows;
}

for (const place of ['where it was', 'in the archive before the first scan of this version'] as const) {
  test(`rows an earlier build lost come back from a file ${place}, as one clean scan counts them`, async () => {
    const wanted = await clean();
    await withStore(async (store, root, codexHome) => {
      await plantOlder(store, codexHome);
      if (place !== 'where it was') {
        const archive = path.join(codexHome, 'archived_sessions');
        await mkdir(archive, { recursive: true });
        for (const file of older) await rename(sessionFile(codexHome, file.name), path.join(archive, path.basename(sessionFile(codexHome, file.name))));
      }
      const scan = () => scanCodex(store, { HOME: root, CODEX_HOME: codexHome });
      await scan();
      assert.deepEqual(counted(store), wanted);
      const once = storeDigest(store);
      const again = await scan();
      assert.deepEqual([again.recordsAdded, again.recordsUpdated, again.filesReRead], [0, 0, 0]);
      assert.equal(storeDigest(store), once);
    });
  });
}

test('a scan that stops at any write of the repair leaves the store as it was', async () => {
  await withStore(async (store, root, codexHome) => {
    await plantOlder(store, codexHome);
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
      try { await store.transaction(() => scanCodex(store, { HOME: root, CODEX_HOME: codexHome })); } catch (error) {
        assert.equal((error as Error).message, 'stopped halfway');
        stopped = true;
      } finally { store.database.run = run; }
      if (!stopped) break;
      stops += 1;
      assert.equal(storeDigest(store), before, `stopped at write ${stopAt}`);
    }
    assert.ok(stops > 5, `${stops} stops`);
    assert.equal(store.records().filter((row) => row.sourceFile === hashValue(sessionFile(codexHome, 'back'))).length, 3);
  });
});
