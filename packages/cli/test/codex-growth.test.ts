// The Codex growing-file criteria through the CLI's own entry point: SC8 (a record read after growth is priced), SC9
// (a store an earlier build made wrong reports what a clean one does) and SC10 (every other row, and a saved receipt,
// is what it was). Each run has its own empty home and DO_NOT_TRACK=1.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rename, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  figures, growSession, limit, minute, openMachineStore, plantWrongStore, sessionFile, sessionMeta, storedRecord, tokenCount,
  turnContext, usageRecord, wrongFiles, writeSession,
} from '../../engine/src/readers/codex/fixtures/growth.js';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import { hashValue, localDay, openStore, type Store, type StoreRecord } from '../../engine/src/store/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

interface Home { codexHome: string; storeFolder: string; run(args: string[]): string }

// A home that holds nothing but what the test writes; every folder the CLI reads or writes is under root.
function homeAt(root: string, codexHome = path.join(root, 'codex')): Home {
  const storeFolder = path.join(root, 'store');
  const env = spawnEnv({ ...process.env, DO_NOT_TRACK: '1', HOME: root, USERPROFILE: root, APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'local-appdata'), XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_DATA_HOME: path.join(root, 'xdg-data'),
    XDG_STATE_HOME: path.join(root, 'xdg-state'), XDG_CACHE_HOME: path.join(root, 'xdg-cache'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-empty'),
    CURSOR_CONFIG_DIR: path.join(root, 'cursor-empty'), CODEX_HOME: codexHome, AIPLANAUDIT_HOME: storeFolder });
  return { codexHome, storeFolder, run(args) {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env });
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  } };
}

interface Report { coverage: { includesUnpriced: boolean }; rows: Array<Record<string, unknown>>; receiptId: string }
const report = (home: Home, ...args: string[]): Report => JSON.parse(home.run(['report', '--by', 'session', '--json', ...args])) as Report;

test('SC8: report --json prices a record read after its Codex file grew between two runs', async () => {
  await withTempFolder(async (root) => {
    const home = homeAt(root);
    const file = sessionFile(home.codexHome, 'priced');
    const cwd = '/synthetic/project-priced';
    const usage = figures(1000, 0, 0, 100, 0);
    await writeSession(file, [sessionMeta(0, { session: 'session-priced', cwd, account: 'account-priced', version: '0.166.0' }),
      turnContext(1, 'gpt-5', cwd), usageRecord(2, 'response-priced-1', usage, 'session-priced')]);
    const figuresOf = (document: Report) => ({ includesUnpriced: document.coverage.includesUnpriced,
      rows: document.rows.map((row) => ({ key: row.key, input: row.inputTokens, output: row.outputTokens, cost: row.apiEquivalent })) });
    const first = figuresOf(report(home));
    // gpt-5 standard: 1,000 input at 1.25 and 100 output at 10 USD per million tokens.
    assert.deepEqual(first.rows.map((row) => [row.input, row.output, row.cost]), [[1000, 100, { currency: 'USD', microUnits: 2250 }]]);
    await growSession(file, [usageRecord(3, 'response-priced-2', usage, 'session-priced')]);
    assert.deepEqual(figuresOf(report(home)), { includesUnpriced: false,
      rows: [{ key: first.rows[0]?.key, input: 2000, output: 200, cost: { currency: 'USD', microUnits: 4500 } }] });
  });
});

for (const place of ['still in place', 'moved to archived_sessions', 'deleted'] as const) {
  test(`SC9: report --json on a store an earlier build made wrong equals a clean one, the files ${place}`, async () => {
    await withTempFolder(async (root) => {
      const home = homeAt(path.join(root, 'wrong-home'), path.join(root, 'codex'));
      const cleanHome = homeAt(path.join(root, 'clean-home'), path.join(root, 'codex'));
      const store = await openMachineStore(home.storeFolder);
      const files = [wrongFiles.perResponse, wrongFiles.totalsWithoutLast, wrongFiles.bothKinds].map((file, index) => (
        { file, target: sessionFile(home.codexHome, `wrong-${index}`) }));
      try {
        for (const { file, target } of files) { await writeSession(target, file.lines); await plantWrongStore(store, target, file); }
      } finally { await store.close(); }
      const wanted = report(cleanHome).rows;
      assert.equal(wanted.length, files.length);
      for (const { target } of files) {
        if (place === 'deleted') await rm(target);
        if (place === 'moved to archived_sessions') {
          const archive = path.join(home.codexHome, 'archived_sessions');
          await mkdir(archive, { recursive: true });
          await rename(target, path.join(archive, path.basename(target)));
        }
      }
      assert.deepEqual(report(home).rows, wanted);
    });
  });
}

const storedRow = (fields: Partial<StoreRecord> & Pick<StoreRecord, 'id' | 'vendor'>): StoreRecord => ({
  machineId: 'machine-synthetic', accountId: null, sessionId: 'unknown', parentSessionId: null, projectKey: null, model: null, tier: 'standard',
  inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWrite5mTokens: 3, cacheWrite1hTokens: 2, reasoningTokens: 1,
  at: minute(50), localDay: localDay(minute(50)), readerVersion: 'codex-2', sourceFile: hashValue('/synthetic/other-file'), sourceOffset: 0, ...fields,
});

test('SC10: one scan of a wrong store moves no other row, and a saved receipt prints what it printed', async () => {
  await withTempFolder(async (root) => {
    const home = homeAt(root);
    // A Codex file that never grew, read by the CLI itself.
    const still = sessionFile(home.codexHome, 'still');
    const cwd = '/synthetic/project-still';
    await writeSession(still, [sessionMeta(30, { session: 'session-still', cwd, account: 'account-still', version: '0.152.0' }), turnContext(31, 'gpt-5', cwd),
      tokenCount(32, { total: figures(400, 100, 0, 30, 3), limits: [limit(60, 300, 1_794_660_000)] }),
      tokenCount(33, { total: figures(650, 150, 0, 45, 5), limits: [limit(61, 300, 1_794_660_000)] })]);
    await (await openMachineStore(home.storeFolder)).close();
    home.run(['scan', '--json']);
    const file = wrongFiles.perResponse;
    const target = sessionFile(home.codexHome, 'wrong');
    await writeSession(target, file.lines);
    // Claude and Cursor rows of this machine whose session is also the text unknown, and rows another machine's
    // export brought in: one names the wrong file's own path and line.
    const others: StoreRecord[] = [
      storedRow({ id: 'claude:message-other', vendor: 'claude', readerVersion: 'claude-2', model: 'claude-opus-4-8' }),
      storedRow({ id: 'cursor:log:other:line', vendor: 'cursor', readerVersion: 'cursor-1' }),
      storedRow({ id: 'codex:response:response-imported', vendor: 'codex', machineId: 'machine-imported', readerVersion: 'codex-1' }),
      storedRow({ id: 'codex:delta:unknown:imported', vendor: 'codex', machineId: 'machine-imported' }),
      storedRow({ id: 'claude:message-imported', vendor: 'claude', machineId: 'machine-imported', readerVersion: 'claude-1' }),
      storedRecord({ line: 5, id: 'codex:response:response-imported-line', tokens: figures(90, 10, 0, 9, 1), session: 'unknown' }, file, hashValue(target), 'machine-imported'),
    ];
    const claudeReading = (machineId: string) => makeQuotaObservation({ vendor: 'claude', machineId, accountId: null, windowLabel: '5h', windowMinutes: 300,
      usedPercent: 12, resetsAt: new Date(1_794_660_000_000).toISOString(), observedAt: minute(6), scope: 'all-models', source: 'statusline' });
    const store = await openStore({ storeOverride: home.storeFolder });
    try {
      for (const row of others) store.upsertRecord(row);
      store.insertQuotaObservation(claudeReading(store.machineId));
      store.insertRawEvent({ vendor: 'claude', sourceFile: hashValue('/synthetic/other-file'), sourceOffset: 0, sniffedVersion: '2.1.0',
        readerVersion: 'claude-2', eventKind: 'assistant', becameRecord: true, envelope: '{}' });
      await plantWrongStore(store, target, file);
    } finally { await store.close(); }

    const receiptId = report(home, '--no-scan').receiptId;
    const printed = home.run(['receipt', receiptId, '--json']);
    const wrongFile = hashValue(target);
    // Every row but the wrong file's own, and its readings, which are told by the account and the times of its lines.
    const bystanders = async () => {
      const open: Store = await openStore({ storeOverride: home.storeFolder });
      try {
        const own = new Set([4, 6, 9].map(minute));
        return {
          records: open.records().filter((row) => row.sourceFile !== wrongFile || row.machineId !== open.machineId),
          readings: open.quotaObservations().filter((row) => row.vendor !== 'codex' || !own.has(row.observedAt)),
          rawEvents: open.rawEvents().filter((row) => row.sourceFile !== wrongFile),
          position: open.getCursor(hashValue(still)),
          receipt: open.receipt(receiptId),
        };
      } finally { await open.close(); }
    };
    const before = await bystanders();
    assert.deepEqual([before.records.length, before.readings.length], [others.length + 2, 3]);
    home.run(['scan', '--json']);
    assert.deepEqual(await bystanders(), before);
    assert.equal(home.run(['receipt', receiptId, '--json']), printed);
  });
});
