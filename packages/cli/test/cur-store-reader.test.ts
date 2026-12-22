import assert from 'node:assert/strict';
import fs from 'node:fs';
import { appendFile, cp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { prepareCursorFixture } from './cursor-fixture.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixtureRoot = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', '3.30.14');
const fixtureHome = path.join(fixtureRoot, 'home');
const composerOne = '00000000-0000-4000-8000-000000000001';

interface CursorConversation {
  sessionId: string;
}

interface CursorStoreReadResult {
  conversations: CursorConversation[];
  failedCopy: boolean;
}

interface CursorSummary {
  vendor: 'cursor';
  filesSeen: number;
  earliestLogDate: string | null;
  earliestConversationDate: string | null;
  conversations: number;
  conversationsWithoutTokens: number;
  joinedRecords: number;
  recordsSeenForJoin: number;
  joinRate: number;
  equalityMatches: number;
  failedCopies: number;
}

interface EngineModule {
  hashValue(value: string): string;
  openStore(options: { storeOverride: string }): Promise<{
    database: {
      all<T>(sql: string, params?: Array<string | number | null>): T[];
    };
    records(): Array<Record<string, unknown>>;
    close(): Promise<void>;
  }>;
  readCursorConversations?: (home: string, options?: { dataFolder?: string; onDatabaseOpen?: (file: string) => void }) => Promise<CursorStoreReadResult>;
  scanCursor(store: unknown, env: NodeJS.ProcessEnv, existing?: ReadonlySet<string>, options?: {
    home?: string;
    storeReadOptions?: { afterCopyAttempt?: (attempt: number) => Promise<void> };
  }): Promise<CursorSummary>;
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(env) });
}

async function sourceSnapshots(home: string) {
  const main = path.join(home, 'User', 'globalStorage', 'state.vscdb');
  const snapshots = await Promise.all([main, `${main}-wal`, `${main}-shm`].map(async (file) => {
    try {
      return { file, bytes: await readFile(file), mtimeMs: (await stat(file)).mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }));
  return snapshots.filter((snapshot) => snapshot !== undefined);
}

function storeText(store: Awaited<ReturnType<EngineModule['openStore']>>): string {
  const tables = store.database.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return JSON.stringify(tables.map(({ name }) => store.database.all<Record<string, unknown>>(`SELECT * FROM "${name}"`)));
}

test('Cursor fixture scan joins records without copying private store content', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root);
    const { cursorHome } = fixture;
    const storeFolder = path.join(root, 'store');
    const before = await sourceSnapshots(cursorHome);
    const env = {
      ...fixture.env,
      TZ: 'Europe/London',
    };

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(scan.status, 0, scan.stderr);
    const summary = (JSON.parse(scan.stdout) as { vendors: CursorSummary[] }).vendors[0];
    assert.ok(summary);

    const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
    const store = await engine.openStore({ storeOverride: storeFolder });
    try {
      const records = store.records();
      assert.ok(records.every((record) => typeof record.sessionId === 'string' && record.sessionId.length > 0));
      const uniqueRecord = records.find((record) => record.at === '2026-11-10T09:16:00.000Z');
      assert.equal(uniqueRecord?.sessionId, `cursor:conversation:${engine.hashValue(composerOne)}`);
      assert.equal(summary.conversations, 4);
      assert.equal(summary.conversationsWithoutTokens, 2);
      assert.equal(summary.joinedRecords, 5);
      assert.equal(summary.recordsSeenForJoin, 7);
      assert.equal(summary.joinRate, 5 / 7);
      assert.equal(summary.equalityMatches, 1);
      assert.equal(summary.failedCopies, 0);
      for (const planted of ['Synthetic planted conversation text.', 'synthetic-access-token', 'user@example.com']) {
        assert.equal(storeText(store).includes(planted), false, planted);
        assert.equal(scan.stdout.includes(planted), false, planted);
      }
    } finally {
      await store.close();
    }

    const after = await sourceSnapshots(cursorHome);
    assert.equal(after.length, before.length);
    for (let index = 0; index < before.length; index += 1) {
      assert.deepEqual(after[index]?.bytes, before[index]?.bytes);
      assert.equal(after[index]?.mtimeMs, before[index]?.mtimeMs);
    }
    const textScan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder], env);
    assert.equal(textScan.status, 0, textScan.stderr);
    assert.match(textScan.stdout, /join rate 5\/7, 1 equality match, 2 conversations with no tokens/);
    const doctor = runCli(['doctor', '--store', storeFolder], env);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /cursor:.*join rate 5\/7; 1 equality match; 2 conversations with no tokens; 0 failed copies/);
  });
});

test('Cursor store copy retries once and records a second change as a failed copy', async () => {
  const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
  await withTempFolder(async (root) => {
    const home = path.join(root, 'cursor');
    const storeFolder = path.join(root, 'store');
    await cp(fixtureHome, home, { recursive: true });
    const wal = path.join(home, 'User', 'globalStorage', 'state.vscdb-wal');
    const store = await engine.openStore({ storeOverride: storeFolder });
    let copyAttempts = 0;
    try {
      const successful = await engine.scanCursor(store, process.env, undefined, { home });
      assert.equal(successful.failedCopies, 0);
      const recordsBefore = store.database.all<{ id: string; sessionId: string }>(
        "SELECT id, sessionId FROM records WHERE vendor = 'cursor' ORDER BY id",
      );
      const joinBefore = store.database.all<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'cursorJoinSummary'",
      )[0]?.value;
      const coverageBefore = store.database.all<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'cursorCoverageSummary'",
      )[0]?.value;
      const summary = await engine.scanCursor(store, process.env, undefined, {
        home,
        storeReadOptions: { afterCopyAttempt: async () => { copyAttempts += 1; await appendFile(wal, Buffer.from([0])); } },
      });
      assert.equal(summary.failedCopies, 1);
      assert.equal(summary.conversations, successful.conversations);
      assert.equal(summary.conversationsWithoutTokens, successful.conversationsWithoutTokens);
      assert.equal(summary.joinedRecords, successful.joinedRecords);
      assert.equal(summary.recordsSeenForJoin, successful.recordsSeenForJoin);
      assert.equal(summary.joinRate, successful.joinRate);
      assert.equal(summary.equalityMatches, successful.equalityMatches);
      assert.equal(summary.earliestConversationDate, successful.earliestConversationDate);
      assert.equal(summary.earliestLogDate, successful.earliestLogDate);
      assert.equal(copyAttempts, 2);
      assert.deepEqual(store.database.all<{ id: string; sessionId: string }>(
        "SELECT id, sessionId FROM records WHERE vendor = 'cursor' ORDER BY id",
      ), recordsBefore);
      assert.deepEqual(JSON.parse(store.database.all<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'cursorJoinSummary'",
      )[0]?.value ?? '{}'), { ...JSON.parse(joinBefore ?? '{}'), failedCopies: 1 });
      assert.equal(store.database.all<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'cursorCoverageSummary'",
      )[0]?.value, coverageBefore);
    } finally {
      await store.close();
    }
    const isolatedHome = path.join(root, 'home');
    const env = {
      ...process.env,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_DATA_HOME: path.join(root, 'data'),
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      CODEX_HOME: path.join(root, 'codex'),
      AIPLANAUDIT_HOME: path.join(root, 'audit'),
    };
    const doctor = runCli(['doctor', '--store', storeFolder], env);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /cursor:.*1 failed copy;/);
  });
});

test('Cursor scan skips only a session folder that vanishes during log discovery', async () => {
  const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
  await withTempFolder(async (root) => {
    const home = path.join(root, 'cursor');
    const storeFolder = path.join(root, 'store');
    const vanishingSession = path.join(home, 'logs', 'vanishing-session');
    await cp(fixtureHome, home, { recursive: true });
    await mkdir(path.join(vanishingSession, 'window'), { recursive: true });
    const store = await engine.openStore({ storeOverride: storeFolder });
    try {
      const successful = await engine.scanCursor(store, process.env, undefined, { home });
      const coverageBefore = store.database.all<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'cursorCoverageSummary'",
      )[0]?.value;
      const originalReaddir = fs.promises.readdir;
      let removed = false;
      fs.promises.readdir = (async (...args: unknown[]) => {
        if (!removed && path.resolve(String(args[0])) === path.resolve(vanishingSession)) {
          removed = true;
          await rm(vanishingSession, { recursive: true });
        }
        return Reflect.apply(originalReaddir, fs.promises, args);
      }) as unknown as typeof fs.promises.readdir;
      syncBuiltinESMExports();
      let raced: CursorSummary;
      try {
        raced = await engine.scanCursor(store, process.env, undefined, { home });
      } finally {
        fs.promises.readdir = originalReaddir;
        syncBuiltinESMExports();
      }
      assert.equal(removed, true);
      assert.equal(raced.filesSeen, successful.filesSeen, 'other session log files should still be read');
      assert.equal(raced.conversations, successful.conversations, 'the Cursor store should still be read');
      assert.equal(store.database.all<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'cursorCoverageSummary'",
      )[0]?.value, coverageBefore, 'stored coverage summary should not be zeroed');
    } finally {
      await store.close();
    }
  });
});

test('Cursor conversation reader includes WAL rows and opens only its private copy', async () => {
  const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
  assert.equal(typeof engine.readCursorConversations, 'function');
  await withTempFolder(async (root) => {
    const fullHome = path.join(root, 'full');
    const mainOnlyHome = path.join(root, 'main-only');
    await cp(fixtureHome, fullHome, { recursive: true });
    const source = path.join(fullHome, 'User', 'globalStorage', 'state.vscdb');
    const mainOnly = path.join(mainOnlyHome, 'User', 'globalStorage', 'state.vscdb');
    await mkdir(path.dirname(mainOnly), { recursive: true });
    await cp(source, mainOnly);
    const opened: string[] = [];
    const dataFolder = path.join(root, 'data');
    await mkdir(dataFolder);
    const full = await engine.readCursorConversations?.(fullHome, { dataFolder, onDatabaseOpen: (file) => opened.push(file) });
    const withoutWal = await engine.readCursorConversations?.(mainOnlyHome, { dataFolder, onDatabaseOpen: (file) => opened.push(file) });
    assert.equal(full?.failedCopy, false);
    assert.equal(withoutWal?.failedCopy, false);
    assert.equal(full?.conversations.length, 4);
    assert.ok((withoutWal?.conversations.length ?? 0) < (full?.conversations.length ?? 0));
    assert.ok(opened.length >= 2);
    assert.ok(opened.every((file) => path.dirname(path.dirname(file)) === path.join(dataFolder, 'vendor-copies')));
    assert.ok(opened.every((file) => file !== source && file !== mainOnly));
  });
});
