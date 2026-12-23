import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../test-helpers.js';
import { acquireStoreLock, inspectLockState, LATEST_SCHEMA_VERSION, localDay, LOCK_STALE_MS, openStore, recordContent,
  storeDigest, type Store, type StoreRecord } from './index.js';
import { openDatabase } from './database.js';

test('migrates an empty native store and enables WAL', async () => {
  await withTempFolder(async (folder) => {
    const store = await openStore({ storeOverride: folder });
    assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION);
    assert.equal(store.database.driver, 'better-sqlite3');
    assert.equal(store.database.wal, true);
    const tables = store.database.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => row.name);
    assert.deepEqual(tables, ['corrections', 'cursorBilledUsage', 'cursors', 'meta', 'quotaObservations', 'rawEvents', 'receipts', 'records']);
    await store.close();
  });
});

test('local day reuses one formatter per time zone', () => {
  const OriginalDateTimeFormat = Intl.DateTimeFormat;
  let constructions = 0;
  class CountingDateTimeFormat extends OriginalDateTimeFormat {
    constructor(locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      constructions += 1;
      super(locales, options);
    }
  }
  Object.defineProperty(Intl, 'DateTimeFormat', { configurable: true, writable: true, value: CountingDateTimeFormat });
  try {
    assert.equal(localDay('2026-01-01T12:00:00.000Z', 'Pacific/Kiritimati'), '2026-01-02');
    assert.equal(localDay('2026-01-02T12:00:00.000Z', 'Pacific/Kiritimati'), '2026-01-03');
    assert.equal(localDay('2026-01-02T12:00:00.000Z', 'Pacific/Pago_Pago'), '2026-01-02');
    assert.equal(constructions, 2);
  } finally {
    Object.defineProperty(Intl, 'DateTimeFormat', { configurable: true, writable: true, value: OriginalDateTimeFormat });
  }
});

test('forced WASM and native drivers open each other stores', async () => {
  await withTempFolder(async (folder) => {
    const nativeFolder = path.join(folder, 'native');
    const native = await openStore({ storeOverride: nativeFolder });
    const machine = native.machineId;
    await native.close();
    const wasmRead = await openStore({ storeOverride: nativeFolder, readonly: true, forceWasm: true });
    assert.equal(wasmRead.database.driver, 'sql.js');
    assert.equal(wasmRead.machineId, machine);
    assert.equal(wasmRead.database.wal, false);
    await wasmRead.close();

    const wasmFolder = path.join(folder, 'wasm');
    const wasm = await openStore({ storeOverride: wasmFolder, forceWasm: true });
    assert.equal(wasm.database.driver, 'sql.js');
    await wasm.close();
    const nativeRead = await openStore({ storeOverride: wasmFolder, readonly: true });
    assert.equal(nativeRead.schemaVersion, LATEST_SCHEMA_VERSION);
    await nativeRead.close();
  });
});

test('forced WASM refuses a store with uncheckpointed WAL rows without changing its files', async () => {
  await withTempFolder(async (folder) => {
    const sourceFolder = path.join(folder, 'source');
    const targetFolder = path.join(folder, 'target');
    const created = await openStore({ storeOverride: sourceFolder });
    const machineId = created.machineId;
    const record = (id: string, sourceOffset: number): StoreRecord => ({
      id, vendor: 'claude', machineId, accountId: null, sessionId: 'synthetic-session', parentSessionId: null,
      projectKey: null, model: 'synthetic-model', tier: 'standard', inputTokens: sourceOffset, outputTokens: 0,
      cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
      at: `2026-11-14T12:00:0${sourceOffset}.000Z`, localDay: '2026-11-14', readerVersion: 'synthetic-1',
      sourceFile: 'synthetic-source', sourceOffset,
    });
    created.insertRecord(record('checkpointed', 1));
    await created.close();

    const sourceFile = path.join(sourceFolder, 'store.db');
    const source = await openDatabase({ file: sourceFile, readonly: false });
    try {
      source.exec('PRAGMA wal_autocheckpoint = 0');
      source.exec('DROP TABLE cursorBilledUsage');
      source.run("UPDATE meta SET value = '4' WHERE key = 'schemaVersion'");
      source.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const inWal = record('in-wal', 2);
      source.run(`INSERT INTO records (${Object.keys(inWal).join(', ')}) VALUES (${Object.keys(inWal).map(() => '?').join(', ')})`,
        Object.values(inWal));
      await mkdir(targetFolder);
      for (const suffix of ['', '-wal', '-shm']) {
        await copyFile(`${sourceFile}${suffix}`, path.join(targetFolder, `store.db${suffix}`));
      }
    } finally {
      await source.close();
    }

    const files = ['', '-wal', '-shm'].map((suffix) => path.join(targetFolder, `store.db${suffix}`));
    assert.ok((await stat(files[1] ?? '')).size > 0);
    const before = await Promise.all(files.map((file) => readFile(file)));
    await assert.rejects(openStore({ storeOverride: targetFolder, forceWasm: true }),
      /The WASM SQLite fallback cannot open a store with a non-empty WAL file\. If AIPLANAUDIT_FORCE_WASM is set, unset it; otherwise use a machine with a prebuilt SQLite driver\.$/);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file))), before);

    const native = await openStore({ storeOverride: targetFolder, readonly: true });
    assert.deepEqual(native.recordIds(), ['checkpointed', 'in-wal']);
    await native.close();
  });
});

test('record content iteration preserves receipt bytes on native and WASM', async () => {
  await withTempFolder(async (folder) => {
    const created = await openStore({ storeOverride: folder });
    const record: StoreRecord = {
      id: 'synthetic-record', vendor: 'claude', machineId: created.machineId, accountId: null,
      sessionId: 'synthetic-session', parentSessionId: null, projectKey: null, model: 'claude-sonnet-4-5',
      tier: 'standard', inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWrite5mTokens: 4,
      cacheWrite1hTokens: 5, reasoningTokens: 6, at: '2026-11-14T12:00:00.000Z', localDay: '2026-11-14',
      readerVersion: 'claude-2', sourceFile: 'synthetic-source', sourceOffset: 7,
    };
    created.insertRecord(record);
    await created.close();
    for (const forceWasm of [false, true]) {
      const store = await openStore({ storeOverride: folder, readonly: true, forceWasm });
      try {
        const iterate = (store as unknown as { iterateRecordContentsById?: (query: object) => IterableIterator<string> })
          .iterateRecordContentsById;
        assert.equal(typeof iterate, 'function');
        if (!iterate) continue;
        assert.deepEqual([...iterate.call(store, {})], [recordContent(record)]);
      } finally { await store.close(); }
    }
  });
});

test('a schema 2 store migrates quota observations on its first write', async () => {
  await withTempFolder(async (folder) => {
    const created = await openStore({ storeOverride: folder });
    await created.close();
    const database = await openDatabase({ file: path.join(folder, 'store.db'), readonly: false });
    database.exec('DROP TABLE quotaObservations');
    database.run("UPDATE meta SET value = '2' WHERE key = 'schemaVersion'");
    await database.close();
    const migrated = await openStore({ storeOverride: folder });
    assert.equal(migrated.schemaVersion, 7);
    assert.equal(migrated.database.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quotaObservations'")?.name, 'quotaObservations');
    await migrated.close();
  });
});

test('a schema 3 read migrates corrections before opening read-only', async () => {
  await withTempFolder(async (folder) => {
    const created = await openStore({ storeOverride: folder });
    await created.close();
    const database = await openDatabase({ file: path.join(folder, 'store.db'), readonly: false });
    database.exec('DROP TABLE corrections');
    database.run("UPDATE meta SET value = '3' WHERE key = 'schemaVersion'");
    await database.close();
    const migrated = await openStore({ storeOverride: folder, readonly: true });
    assert.equal(migrated.schemaVersion, 7);
    assert.equal(migrated.database.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'corrections'")?.name, 'corrections');
    await migrated.close();
  });
});

test('stores newer than the binary are refused without changing their contents', async () => {
  await withTempFolder(async (folder) => {
    const created = await openStore({ storeOverride: folder });
    created.database.run("UPDATE meta SET value = '8' WHERE key = 'schemaVersion'");
    const digest = storeDigest(created);
    await created.close();
    const file = path.join(folder, 'store.db');
    const bytes = await readFile(file);
    for (const readonly of [true, false]) {
      await assert.rejects(openStore({ storeOverride: folder, readonly }), /store schema 8 is newer than binary schema 7/);
      const database = await openDatabase({ file, readonly: true });
      assert.equal(storeDigest({ database } as Store), digest);
      await database.close();
      assert.deepEqual(await readFile(file), bytes);
    }
  });
});

test('a non-integer schema version makes the store unreadable', async () => {
  await withTempFolder(async (folder) => {
    const created = await openStore({ storeOverride: folder });
    created.database.run("UPDATE meta SET value = 'abc' WHERE key = 'schemaVersion'");
    await created.close();
    await assert.rejects(openStore({ storeOverride: folder, readonly: true }), /schemaVersion must be a finite integer/);
  });
});

test('lock older than the stale limit is kept while its local owner is alive', async () => {
  await withTempFolder(async (folder) => {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'store.lock'), JSON.stringify({ pid: process.pid, createdAt: Date.now() - LOCK_STALE_MS - 1, host: os.hostname() }));
    await assert.rejects(acquireStoreLock(folder, 25), /locked past/);
    await access(path.join(folder, 'store.lock'));
  });
});

test('lock from a provably ended local process is broken', async () => {
  await withTempFolder(async (folder) => {
    await mkdir(folder, { recursive: true });
    const child = spawn(process.execPath, ['-e', '']);
    const pid = child.pid;
    assert.ok(pid);
    await once(child, 'exit');
    await writeFile(path.join(folder, 'store.lock'), JSON.stringify({ pid, createdAt: Date.now(), host: os.hostname() }));
    const release = await acquireStoreLock(folder, 25);
    await release();
  });
});

test('remote lock uses age while a legacy body uses its local pid', async () => {
  await withTempFolder(async (folder) => {
    await mkdir(folder, { recursive: true });
    const lock = path.join(folder, 'store.lock');
    await writeFile(lock, JSON.stringify({ pid: process.pid, createdAt: Date.now(), host: 'remote-host.invalid' }));
    await assert.rejects(acquireStoreLock(folder, 25), /locked past/);
    await writeFile(lock, JSON.stringify({ pid: process.pid, createdAt: Date.now() - LOCK_STALE_MS - 1, host: 'remote-host.invalid' }));
    const remoteRelease = await acquireStoreLock(folder, 25);
    await remoteRelease();
    await writeFile(lock, JSON.stringify({ pid: process.pid, createdAt: 0 }));
    await assert.rejects(acquireStoreLock(folder, 25), /locked past/);
  });
});

test('fresh empty and half-written locks wait while old unreadable locks are broken', async () => {
  await withTempFolder(async (folder) => {
    await mkdir(folder, { recursive: true });
    const lock = path.join(folder, 'store.lock');
    for (const body of ['', '{"pid":']) {
      await writeFile(lock, body);
      const fresh = await inspectLockState(folder);
      assert.equal(fresh.kind, 'unreadable');
      await assert.rejects(acquireStoreLock(folder, 25), /locked past/);
      const old = new Date(Date.now() - LOCK_STALE_MS - 1_000);
      await utimes(lock, old, old);
      const aged = await inspectLockState(folder);
      assert.equal(aged.kind, 'unreadable');
      assert.equal(aged.kind === 'unreadable' && aged.stale, true);
      const release = await acquireStoreLock(folder, 25);
      await release();
    }
  });
});

test('fresh unreadable lock holds a normal writer through the two second timeout', async () => {
  await withTempFolder(async (folder) => {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'store.lock'), '');
    const started = Date.now();
    await assert.rejects(openStore({ storeOverride: folder }), /locked past 2000 ms/);
    assert.ok(Date.now() - started >= 1_900);
  });
});

test('short lock waits never acquire after their deadline', async () => {
  await withTempFolder(async (folder) => {
    await mkdir(folder, { recursive: true });
    const release = await acquireStoreLock(folder);
    const released = new Promise<void>((resolve) => {
      setTimeout(() => { void release().then(resolve); }, 35);
    });
    const started = Date.now();
    await assert.rejects(acquireStoreLock(folder, 25), /locked past 25 ms/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 20 && elapsed < 50, `elapsed ${elapsed} ms`);
    await released;
  });
});

test('raw database bytes never contain text or path sentinels', async () => {
  await withTempFolder(async (folder) => {
    const fixtureHome = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home');
    const previousConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = fixtureHome;
    try {
      const { scanClaude } = await import('../readers/claude/read.js');
      const store = await openStore({ storeOverride: folder });
      await scanClaude(store);
      const assistantEnvelope = store.rawEvents().find((event) => event.becameRecord)?.envelope ?? '';
      assert.match(assistantEnvelope, /"projectKey":"[a-f0-9]{64}"/);
      assert.match(assistantEnvelope, /"service_tier":"standard"/);
      assert.match(assistantEnvelope, /"type":"message"/);
      await store.close();
      const files = [path.join(folder, 'store.db'), path.join(folder, 'store.db-wal')];
      const bytes = Buffer.concat(await Promise.all(files.map(async (file) => {
        try { return await readFile(file); } catch { return Buffer.alloc(0); }
      })));
      for (const sentinel of ['PROMPT_SENTINEL_NEVER_STORE', 'ASSISTANT_SENTINEL_NEVER_STORE', 'THINKING_SENTINEL_NEVER_STORE',
        'TOOL_INPUT_SENTINEL_NEVER_STORE', 'TOOL_RESULT_SENTINEL_NEVER_STORE', '/home/example/project-a']) {
        assert.equal(bytes.includes(Buffer.from(sentinel)), false, sentinel);
      }
    } finally {
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig;
    }
  });
});

test('(g) a new store.db is 0600 and an existing 0644 store is tightened to 0600 at open', { skip: process.platform === 'win32' ? 'POSIX modes' : false }, async () => {
  await withTempFolder(async (folder) => {
    const file = path.join(folder, 'store.db');
    const mode = async (target: string): Promise<number> => (await stat(target)).mode & 0o777;
    const fresh = await openStore({ storeOverride: folder });
    try {
      assert.equal(await mode(file), 0o600);
      for (const suffix of ['-wal', '-shm']) assert.equal(await mode(`${file}${suffix}`), 0o600, suffix);
    } finally { await fresh.close(); }
    const { chmod } = await import('node:fs/promises');
    const holder = await openDatabase({ file, readonly: false });
    try {
      for (const suffix of ['', '-wal', '-shm']) await chmod(`${file}${suffix}`, 0o644);
      const reopened = await openStore({ storeOverride: folder });
      try {
        for (const suffix of ['', '-wal', '-shm']) assert.equal(await mode(`${file}${suffix}`), 0o600, `reopened ${suffix}`);
      } finally { await reopened.close(); }
    } finally { await holder.close(); }
    await chmod(file, 0o644);
    const readonly = await openStore({ storeOverride: folder, readonly: true });
    try { assert.equal(await mode(file), 0o600, 'a read-only open tightens too'); } finally { await readonly.close(); }
  });
});
