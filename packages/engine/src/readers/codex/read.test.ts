import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { hashValue, openStore, normalizeProjectPath } from '../../store/index.js';
import { openDatabase } from '../../store/database.js';
import { withTempFolder } from '../../test-helpers.js';
import { READ_CHUNK_BYTES } from '../lines.js';
import { buildRate } from '../../rate/index.js';
import { scanCodex } from './read.js';

const fixtures = path.resolve('packages', 'engine', 'src', 'readers', 'codex', 'fixtures');

for (const version of ['0.152.0', '0.153.4', '0.166.0']) {
  test(`Codex ${version} fixture matches known totals and a second scan adds nothing`, async () => {
    await withTempFolder(async (root) => {
      const codexHome = path.join(root, 'codex');
      await cp(path.join(fixtures, version, 'home'), codexHome, { recursive: true });
      const totals = JSON.parse(await readFile(path.join(fixtures, version, 'totals.json'), 'utf8')) as Record<string, number>;
      const store = await openStore({ storeOverride: path.join(root, 'store') });
      try {
        const first = await scanCodex(store, { CODEX_HOME: codexHome });
        assert.equal(first.recordsAdded, totals.records);
        assert.equal(first.unknownEvents, totals.unknownEvents);
        const records = store.records();
        assert.equal(records.reduce((sum, row) => sum + row.inputTokens, 0), totals.inputTokens);
        assert.equal(records.reduce((sum, row) => sum + row.cacheReadTokens, 0), totals.cacheReadTokens);
        assert.equal(records.reduce((sum, row) => sum + row.outputTokens, 0), totals.outputTokens);
        assert.equal(records.reduce((sum, row) => sum + row.reasoningTokens, 0), totals.reasoningTokens);
        assert.equal((await scanCodex(store, { CODEX_HOME: codexHome })).recordsAdded, 0);
      } finally { await store.close(); }
    });
  });
}

test('Codex zstd archive is decompressed and deduped against an archived copy', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const archive = path.join(codexHome, 'archived_sessions');
    await mkdir(archive, { recursive: true });
    const source = await readFile(path.join(fixtures, '0.153.4', 'home', 'sessions', '2026', '11', '14', 'rollout-response.jsonl'));
    await writeFile(path.join(archive, 'rollout-copy.jsonl.zst'), zstdCompressSync(source));
    await writeFile(path.join(archive, 'rollout-copy.jsonl'), source);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const result = await scanCodex(store, { CODEX_HOME: codexHome });
      assert.equal(result.recordsAdded, 1);
      assert.equal(store.records().length, 1);
      assert.equal((await scanCodex(store, { CODEX_HOME: codexHome })).recordsAdded, 0);
    } finally { await store.close(); }
  });
});

test('Codex envelope excludes content sentinels from database bytes', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    await cp(path.join(fixtures, '0.166.0', 'home'), codexHome, { recursive: true });
    const storeFolder = path.join(root, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    await scanCodex(store, { CODEX_HOME: codexHome });
    await store.close();
    const bytes = await readFile(path.join(storeFolder, 'store.db'));
    const body = bytes.toString('utf8');
    for (const sentinel of ['user-secret-sentinel', 'reasoning-secret-sentinel', 'encrypted-secret-sentinel', 'argument-secret-sentinel',
      'output-secret-sentinel', 'path-secret-sentinel', 'branch-secret-sentinel', 'account-secret-sentinel', 'session-name-secret-sentinel']) {
      assert.equal(body.includes(sentinel), false, sentinel);
    }
    assert.equal(body.includes('gpt-6-sol'), true);
  });
});

test('Codex rate limits create one idempotent observation and keep every forbidden field out of store files', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    await cp(path.join(fixtures, '0.152.0', 'home'), codexHome, { recursive: true });
    const storeFolder = path.join(root, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    const first = await scanCodex(store, { CODEX_HOME: codexHome });
    assert.equal(first.recordsAdded, 2);
    assert.equal(store.quotaObservations().length, 1);
    assert.equal(store.quotaObservations()[0]?.usedPercent, 10);
    assert.equal((await scanCodex(store, { CODEX_HOME: codexHome })).recordsAdded, 0);
    assert.equal(store.quotaObservations().length, 1);
    await store.close();
    const bytes = Buffer.concat(await Promise.all(['store.db', 'store.db-wal', 'store.db-shm'].map(async (name) => {
      try { return await readFile(path.join(storeFolder, name)); } catch { return Buffer.alloc(0); }
    })));
    for (const sentinel of ['PLAN_SENTINEL_NEVER_STORE', 'CREDITS_SENTINEL_NEVER_STORE', 'LIMIT_NAME_SENTINEL_NEVER_STORE',
      'LIMIT_ID_SENTINEL_NEVER_STORE', 'INDIVIDUAL_LIMIT_SENTINEL_NEVER_STORE', 'SPEND_CONTROL_SENTINEL_NEVER_STORE',
      'REACHED_TYPE_SENTINEL_NEVER_STORE']) assert.equal(bytes.includes(Buffer.from(sentinel)), false, sentinel);
  });
});

test('Codex backfills pre-metadata quota observations into the proven account series', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const folder = path.join(codexHome, 'sessions', '2026', '11', '14');
    await mkdir(folder, { recursive: true });
    const rate = (timestamp: string, usedPercent: number, total: number) => ({ timestamp, type: 'event_msg', payload: {
      type: 'token_count', info: { total_token_usage: { input_tokens: total }, last_token_usage: { input_tokens: total } },
      rate_limits: { primary: { used_percent: usedPercent, window_minutes: 300, resets_at: 1_795_000_000 } },
    } });
    const events = [
      rate('2026-11-14T10:00:00.000Z', 10, 100),
      { timestamp: '2026-11-14T10:30:00.000Z', type: 'session_meta', payload: {
        session_id: 'synthetic-session', cli_version: '0.166.0', creator_account_id: 'synthetic-account',
      } },
      rate('2026-11-14T11:00:00.000Z', 20, 200),
    ];
    await writeFile(path.join(folder, 'rollout-account.jsonl'), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    await scanCodex(store, { CODEX_HOME: codexHome });
    const observations = store.quotaObservations();
    assert.equal(observations.length, 2);
    assert.equal(new Set(observations.map((row) => row.accountId)).size, 1);
    assert.equal(observations[0]?.accountId, hashValue('synthetic-account'));
    assert.equal(buildRate(store, { until: '2026-11-14T12:00:00.000Z' }, new Date('2026-11-14T12:00:00.000Z')).pairs.length, 1);
    await store.close();
  });
});

test('Codex reader upgrade rereads an unchanged cursor and refreshes records once', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    await cp(path.join(fixtures, '0.152.0', 'home'), codexHome, { recursive: true });
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    await scanCodex(store, { CODEX_HOME: codexHome });
    store.database.run("UPDATE cursors SET readerVersion = 'codex-1'");
    store.database.run("UPDATE records SET readerVersion = 'codex-1'");
    const upgraded = await scanCodex(store, { CODEX_HOME: codexHome });
    assert.equal(upgraded.filesReRead, 1);
    assert.equal(upgraded.recordsUpdated, 2);
    assert.ok(store.records().every((row) => row.readerVersion === 'codex-2'));
    assert.equal(store.quotaObservations().length, 1);
    await store.close();
  });
});

test('project path normalization joins Windows and WSL spellings', () => {
  assert.equal(normalizeProjectPath('C:\\Users\\example\\project-b'), normalizeProjectPath('/mnt/c/Users/example/project-b'));
});

test('Codex CRLF, unparseable and partial lines keep byte-accurate cursors', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const folder = path.join(codexHome, 'sessions', '2026', '11', '14');
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, 'rollout-edge.jsonl');
    const lines = [
      JSON.stringify({ timestamp: '2026-11-14T13:00:00.000Z', type: 'session_meta', payload: { session_id: 'edge-session', cli_version: '0.166.0' } }),
      JSON.stringify({ timestamp: '2026-11-14T13:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5' } }),
      JSON.stringify({ timestamp: '2026-11-14T13:00:02.000Z', type: 'token_usage_record', payload: { response_id: 'edge-response', usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: 1 } } }),
      'not-json',
    ];
    await writeFile(file, `${lines.join('\r\n')}\r\n{"timestamp":"partial`);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const result = await scanCodex(store, { CODEX_HOME: codexHome });
      assert.equal(result.recordsAdded, 1);
      assert.equal(result.unparsedLines, 1);
      const cursor = store.getCursor(hashValue(file));
      assert.ok(cursor);
      assert.ok((cursor?.byteOffset ?? 0) < (await stat(file)).size);
    } finally { await store.close(); }
  });
});

test('logs_2.sqlite is read from a private copy and service tier joins by thread id', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    await cp(path.join(fixtures, '0.153.4', 'home'), codexHome, { recursive: true });
    const logs = await openDatabase({ file: path.join(codexHome, 'logs_2.sqlite'), readonly: false });
    logs.exec('CREATE TABLE logs (thread_id TEXT, service_tier TEXT)');
    logs.run('INSERT INTO logs(thread_id, service_tier) VALUES (?, ?)', ['session-response-synthetic', 'priority']);
    await logs.close();
    const snapshot = async (): Promise<Array<{ path: string; size: number; mtimeMs: number }>> => {
      const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
      const visit = async (folder: string): Promise<void> => {
        for (const entry of await readdir(folder, { withFileTypes: true })) {
          const target = path.join(folder, entry.name);
          const details = await stat(target);
          entries.push({ path: path.relative(codexHome, target), size: details.size, mtimeMs: details.mtimeMs });
          if (entry.isDirectory()) await visit(target);
        }
      };
      await visit(codexHome);
      return entries.sort((left, right) => left.path.localeCompare(right.path));
    };
    const before = await snapshot();
    assert.equal(before.some((entry) => /^logs_2\.sqlite-(?:wal|shm)$/.test(entry.path)), false);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      await scanCodex(store, { CODEX_HOME: codexHome });
      assert.equal(store.records()[0]?.tier, 'fast');
      assert.deepEqual(await snapshot(), before);
    } finally { await store.close(); }
  });
});

test('Codex scan reads a plain session file in pieces, never whole, with the offsets a whole read gave', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const folder = path.join(codexHome, 'sessions', '2026', '11', '14');
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, 'rollout-large.jsonl');
    // About 10 MiB of 2 KiB lines with one line longer than a read piece; a CRLF line and a partial last line.
    const event = (index: number, filler: string) => JSON.stringify({ timestamp: '2026-11-14T13:00:01.000Z', type: 'event_msg', payload: { type: 'agent_message', message: `${index}-${filler}` } });
    const lines = [JSON.stringify({ timestamp: '2026-11-14T13:00:00.000Z', type: 'session_meta', payload: { session_id: 'large-session', cli_version: '0.166.0' } }),
      ...Array.from({ length: 5000 }, (_, index) => event(index, 'x'.repeat(2000)))];
    lines.splice(2500, 0, event(-1, 'y'.repeat(1_100_000)));
    lines[10] = `${lines[10]}\r`;
    const complete = `${lines.join('\n')}\n`;
    await writeFile(file, `${complete}{"timestamp":"partial`);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const before = process.memoryUsage().arrayBuffers;
      let highest = before;
      const insertRawEvent = store.insertRawEvent.bind(store);
      store.insertRawEvent = (row) => {
        highest = Math.max(highest, process.memoryUsage().arrayBuffers);
        insertRawEvent(row);
      };
      const result = await scanCodex(store, { CODEX_HOME: codexHome });
      assert.equal(result.unparsedLines, 0);
      let at = 0;
      const expected = lines.map((line) => { const offset = at; at += Buffer.byteLength(line) + 1; return offset; });
      const offsets = store.database.all<{ sourceOffset: number }>("SELECT sourceOffset FROM rawEvents WHERE vendor = 'codex' ORDER BY sourceOffset")
        .map((row) => row.sourceOffset);
      assert.deepEqual(offsets, expected);
      assert.equal(store.getCursor(hashValue(file))?.byteOffset, Buffer.byteLength(complete));
      const held = highest - before;
      assert.ok(held < 6 * 1024 * 1024, `held ${(held / 1048576).toFixed(1)} MiB of Buffers reading a ${(Buffer.byteLength(complete) / 1048576).toFixed(1)} MiB file`);
    } finally { await store.close(); }
  });
});

// The FileHandle class is not exported; its prototype is reached through one opened handle, so a test can fail a read
// without any option in the product.
async function withFileHandlePatch(file: string, patch: (prototype: Record<string, (...args: never[]) => unknown>) => () => void,
  run: () => Promise<void>): Promise<void> {
  const probe = await open(file, 'r');
  const prototype = Object.getPrototypeOf(probe) as Record<string, (...args: never[]) => unknown>;
  await probe.close();
  const restore = patch(prototype);
  try { await run(); } finally { restore(); }
}

// FileHandle.close is an own field of each handle, not on the prototype, so a leaked handle is seen as a descriptor
// still open in this process.
const openDescriptors = async (): Promise<number> => (await readdir(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd')).length;

const rolloutLines = (session: string, count: number, filler = '') => [
  JSON.stringify({ timestamp: '2026-11-14T13:00:00.000Z', type: 'session_meta', payload: { session_id: session, cli_version: '0.166.0' } }),
  ...Array.from({ length: count }, (_, index) => JSON.stringify({ timestamp: '2026-11-14T13:00:01.000Z', type: 'event_msg', payload: { type: 'agent_message', message: `${index}-${filler}` } })),
];

test('Codex scan skips a file whose read fails part-way, reads the others and says so, as a failed whole read did', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const folder = path.join(codexHome, 'sessions', '2026', '11', '14');
    await mkdir(folder, { recursive: true });
    // a and c are read in one piece; b is about 2.5 MiB, so its second piece is read past READ_CHUNK_BYTES and fails.
    const files = { a: rolloutLines('session-a', 3), b: rolloutLines('session-b', 1200, 'x'.repeat(2000)), c: rolloutLines('session-c', 3) };
    for (const [name, lines] of Object.entries(files)) await writeFile(path.join(folder, `rollout-${name}.jsonl`), `${lines.join('\n')}\n`);
    const rows = (store: Awaited<ReturnType<typeof openStore>>, name: string) => {
      const sourceFile = hashValue(path.join(folder, `rollout-${name}.jsonl`));
      return {
        rawEvents: store.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM rawEvents WHERE sourceFile = ?', [sourceFile])?.count,
        cursor: store.getCursor(sourceFile)?.byteOffset,
      };
    };
    const size = async (name: string) => (await stat(path.join(folder, `rollout-${name}.jsonl`))).size;
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      let failedReads = 0;
      await withFileHandlePatch(path.join(folder, 'rollout-a.jsonl'), (prototype) => {
        const read = prototype.read!;
        prototype.read = function (this: unknown, ...args: never[]) {
          if (Number(args[3]) >= READ_CHUNK_BYTES) {
            failedReads += 1;
            return Promise.reject(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }));
          }
          return read.apply(this, args);
        };
        return () => { prototype.read = read; };
      }, async () => {
        const result = await scanCodex(store, { CODEX_HOME: codexHome });
        assert.equal(failedReads, 1);
        assert.equal(result.filesSeen, 3);
        assert.equal(result.filesSkipped, 1);
        assert.equal(result.cursorsAdvanced, 2);
      });
      assert.deepEqual(rows(store, 'a'), { rawEvents: 4, cursor: await size('a') });
      assert.deepEqual(rows(store, 'c'), { rawEvents: 4, cursor: await size('c') });
      // Codex writes a file's rows only after its read ends, so the part-read file leaves nothing, as a failed whole read did.
      assert.deepEqual(rows(store, 'b'), { rawEvents: 0, cursor: undefined });
      const next = await scanCodex(store, { CODEX_HOME: codexHome });
      assert.equal(next.filesSkipped, 0);
      assert.deepEqual(rows(store, 'b'), { rawEvents: files.b.length, cursor: await size('b') });
    } finally { await store.close(); }
  });
});

test('Codex scan closes the file handle when it throws between open and read', { skip: process.platform === 'win32' && 'no list of open descriptors on Windows' }, async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const folder = path.join(codexHome, 'sessions', '2026', '11', '14');
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, 'rollout-a.jsonl');
    await writeFile(file, `${rolloutLines('session-a', 1).join('\n')}\n`);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const descriptors = await openDescriptors();
      const getCursor = store.getCursor.bind(store);
      store.getCursor = () => { throw new Error('cursor lookup failed'); };
      try {
        await assert.rejects(scanCodex(store, { CODEX_HOME: codexHome }), /cursor lookup failed/);
      } finally { store.getCursor = getCursor; }
      assert.equal(await openDescriptors(), descriptors, 'the handle opened for the one session file was not closed');
    } finally { await store.close(); }
  });
});

test('Codex .zst archive offsets advance by each decoded line, invalid UTF-8 next to a line break included', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const archive = path.join(codexHome, 'archived_sessions');
    await mkdir(archive, { recursive: true });
    const meta = JSON.stringify({ timestamp: '2026-11-14T13:00:00.000Z', type: 'session_meta', payload: { session_id: 'zst-session', cli_version: '0.166.0' } });
    const message = (index: number) => JSON.stringify({ timestamp: '2026-11-14T13:00:01.000Z', type: 'event_msg', payload: { type: 'agent_message', message: `m${index}` } });
    // Two bytes of a three-byte sequence just before an LF, and a lone continuation byte just after one: each decodes
    // to one U+FFFD (three bytes), so the rule's offsets run ahead of the raw bytes from the second line on.
    const source = Buffer.concat([Buffer.from(`${meta}\n${message(1)}`), Buffer.from([0xe2, 0x82]), Buffer.from('\n'),
      Buffer.from([0x80]), Buffer.from(`${message(2)}\n${message(3)}\n`)]);
    const file = path.join(archive, 'rollout-invalid.jsonl.zst');
    await writeFile(file, zstdCompressSync(source));
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const result = await scanCodex(store, { CODEX_HOME: codexHome });
      assert.equal(result.unparsedLines, 2);
      const second = Buffer.byteLength(meta) + 1;
      const third = second + Buffer.byteLength(message(1)) + 3 + 1;
      const fourth = third + 3 + Buffer.byteLength(message(2)) + 1;
      const rows = store.database.all<{ sourceOffset: number; eventKind: string }>("SELECT sourceOffset, eventKind FROM rawEvents WHERE vendor = 'codex' ORDER BY sourceOffset");
      assert.deepEqual(rows, [{ sourceOffset: 0, eventKind: 'session_meta' }, { sourceOffset: second, eventKind: 'unknown' },
        { sourceOffset: third, eventKind: 'unknown' }, { sourceOffset: fourth, eventKind: 'event_msg/agent_message' }]);
      assert.equal(fourth, source.indexOf(Buffer.from(message(3))) + 3, 'the decoded offsets run three bytes ahead of the raw ones');
      assert.equal(store.getCursor(hashValue(file))?.byteOffset, (await stat(file)).size);
    } finally { await store.close(); }
  });
});

test('Codex scan closes the file handle when a line\'s own processing throws', { skip: process.platform === 'win32' && 'no list of open descriptors on Windows' }, async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const folder = path.join(codexHome, 'sessions', '2026', '11', '14');
    await mkdir(folder, { recursive: true });
    // An unparsable line is stored as it is read, inside the read; parsed events are written after it.
    await writeFile(path.join(folder, 'rollout-a.jsonl'), `${rolloutLines('session-a', 1).join('\n')}\n{not json\n`);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const descriptors = await openDescriptors();
      const insertRawEvent = store.insertRawEvent.bind(store);
      store.insertRawEvent = () => { throw new Error('raw event insert failed'); };
      try {
        await assert.rejects(scanCodex(store, { CODEX_HOME: codexHome }), /raw event insert failed/);
      } finally { store.insertRawEvent = insertRawEvent; }
      assert.equal(await openDescriptors(), descriptors, 'the handle opened for the one session file was not closed');
    } finally { await store.close(); }
  });
});

test('Codex scan of a file that grows after its first read ends, after the next scan, equal to a clean scan of the final file', async () => {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const folder = path.join(codexHome, 'sessions', '2026', '11', '14');
    await mkdir(folder, { recursive: true });
    const lines = rolloutLines('session-grow', 5);
    const final = Buffer.from(`${lines.join('\n')}\n`);
    // When the scan opens the file it holds two lines and half the third; the rest lands just after the first read.
    const cut = Buffer.byteLength(`${lines[0]}\n${lines[1]}\n`) + Math.floor(Buffer.byteLength(lines[2]!) / 2);
    const file = path.join(folder, 'rollout-grow.jsonl');
    await writeFile(file, final.subarray(0, cut));
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    const clean = await openStore({ storeOverride: path.join(root, 'clean-store') });
    try {
      let appended = false;
      await withFileHandlePatch(file, (prototype) => {
        const read = prototype.read!;
        prototype.read = async function (this: unknown, ...args: never[]) {
          const result = await read.apply(this, args);
          if (!appended) { appended = true; await appendFile(file, final.subarray(cut)); }
          return result;
        };
        return () => { prototype.read = read; };
      }, async () => { await scanCodex(store, { CODEX_HOME: codexHome }); });
      assert.equal(appended, true);
      await scanCodex(store, { CODEX_HOME: codexHome });
      assert.equal((await stat(file)).size, final.length);
      await scanCodex(clean, { CODEX_HOME: codexHome });
      const rows = (target: typeof store) => ({
        rawEvents: target.database.all("SELECT * FROM rawEvents WHERE vendor = 'codex' ORDER BY sourceFile, sourceOffset"),
        cursors: target.database.all('SELECT * FROM cursors ORDER BY sourceFile'),
      });
      assert.equal(rows(store).rawEvents.length, lines.length);
      assert.deepEqual(rows(store), rows(clean));
    } finally { await store.close(); await clean.close(); }
  });
});
