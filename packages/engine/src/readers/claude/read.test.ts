import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, open, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { hashValue, openStore } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { READ_CHUNK_BYTES } from '../lines.js';
import { claudeLocationTable } from './detect.js';
import { scanClaude } from './read.js';
import { recordsFromEvent } from './schema.js';

const fixtureRoot = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319');
const groupFixture = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.325-subagent');

async function withConfig(home: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try { await run(); } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
}

test('location table is data driven for every OS and configured homes replace default reads', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const delimiter = platform === 'win32' ? ';' : ':';
    const rows = claudeLocationTable({ platform, home: platform === 'win32' ? 'C:\\Users\\example' : '/home/example', tmpdir: '/tmp', env: { CLAUDE_CONFIG_DIR: ['one', 'two'].join(delimiter) } });
    assert.equal(rows.filter((row) => row.source === 'CLAUDE_CONFIG_DIR').length, 2);
    assert.ok(rows.filter((row) => row.source === 'default').every((row) => !row.readByThisVersion));
    assert.ok(rows.filter((row) => row.environment === 'wsl').every((row) => row.verification === 'unprobed'));
    if (platform === 'win32') assert.ok(rows.every((row) => row.verification === 'unprobed'));
  }
});

test('Claude group in one scan keeps the sidecar final counts', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    await cp(path.join(groupFixture, 'home'), home, { recursive: true });
    const totals = JSON.parse(await readFile(path.join(groupFixture, 'totals.json'), 'utf8')) as { records: number; outputTokens: number };
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      const result = await scanClaude(store);
      assert.equal(result.recordsAdded, totals.records);
      assert.equal(result.recordsUpdated, 0);
      assert.equal(store.records()[0]?.outputTokens, totals.outputTokens);
      await store.close();
    });
  });
});

test('Claude group split across two scans updates the existing record', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    const target = path.join(home, 'projects', 'project-a', 'subagents', 'agent.jsonl');
    await mkdir(path.dirname(target), { recursive: true });
    const source = await readFile(path.join(groupFixture, 'home', 'projects', 'project-a', 'subagents', 'agent-synthetic.jsonl'), 'utf8');
    const lines = source.trimEnd().split('\n');
    await writeFile(target, `${lines[0]}\n`);
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      assert.equal((await scanClaude(store)).recordsAdded, 1);
      await appendFile(target, `${lines.slice(1).join('\n')}\n`);
      const second = await scanClaude(store);
      assert.equal(second.recordsAdded, 0);
      assert.equal(second.recordsUpdated, 1);
      assert.equal(store.records()[0]?.outputTokens, 11);
      await store.close();
    });
  });
});

test('Claude reader upgrade rereads old cursors and leaves missing files at claude-1', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    await cp(path.join(groupFixture, 'home'), home, { recursive: true });
    const file = path.join(home, 'projects', 'project-a', 'subagents', 'agent-synthetic.jsonl');
    const bytes = await readFile(file);
    const firstLine = bytes.toString('utf8').split('\n')[0] as string;
    const sourceFile = hashValue(file);
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      const old = recordsFromEvent(JSON.parse(firstLine), { machineId: store.machineId, sourceFile, sourceOffset: 0,
        subagentParentSessionId: 'session-parent-synthetic', subagentId: 'agent-group-synthetic' })[0];
      assert.ok(old);
      store.upsertRecord({ ...old, readerVersion: 'claude-1' });
      store.upsertRecord({ ...old, id: 'claude:gone:request:0', sourceFile: 'gone-file', outputTokens: 4, readerVersion: 'claude-1' });
      const details = await stat(file);
      store.putCursor({ sourceFile, size: details.size, mtime: details.mtimeMs, byteOffset: bytes.length, readerVersion: 'claude-1' });
      const result = await scanClaude(store);
      assert.equal(result.filesReRead, 1);
      const corrected = store.records().find((item) => item.id === old.id);
      const gone = store.records().find((item) => item.id === 'claude:gone:request:0');
      assert.equal(corrected?.outputTokens, 11);
      assert.equal(corrected?.readerVersion, 'claude-2');
      assert.equal(gone?.outputTokens, 4);
      assert.equal(gone?.readerVersion, 'claude-1');
      await store.close();
    });
  });
});

test('same Claude group copied to a second file is counted once', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    await cp(path.join(groupFixture, 'home'), home, { recursive: true });
    const source = path.join(home, 'projects', 'project-a', 'subagents', 'agent-synthetic.jsonl');
    const copy = path.join(home, 'projects', 'project-b', 'subagents', 'copy.jsonl');
    await mkdir(path.dirname(copy), { recursive: true });
    await cp(source, copy);
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      await scanClaude(store);
      assert.equal(store.records().length, 1);
      assert.equal(store.records()[0]?.outputTokens, 11);
      await store.close();
    });
  });
});

test('fixture totals, unknowns, idempotence and stable ids match the sidecar', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    await cp(path.join(fixtureRoot, 'home'), home, { recursive: true });
    const totals = JSON.parse(await readFile(path.join(fixtureRoot, 'totals.json'), 'utf8')) as { records: number; unknownEvents: number; unparsedLines: number; tokens: Record<string, number> };
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      const first = await scanClaude(store);
      assert.equal(first.recordsAdded, totals.records);
      assert.equal(first.unknownEvents, totals.unknownEvents);
      assert.equal(first.unparsedLines, totals.unparsedLines);
      const records = store.records();
      assert.equal(records.reduce((sum, row) => sum + row.inputTokens, 0), totals.tokens.input);
      assert.equal(records.reduce((sum, row) => sum + row.outputTokens, 0), totals.tokens.output);
      const second = await scanClaude(store);
      assert.equal(second.recordsAdded, 0);
      assert.equal(second.cursorsAdvanced, 0);
      const fork = path.join(home, 'projects', 'project-fork', 'fork.jsonl');
      await mkdir(path.dirname(fork), { recursive: true });
      await cp(path.join(home, 'projects', 'project-a', 'session.jsonl'), fork);
      const forked = await scanClaude(store);
      assert.equal(forked.recordsAdded, 0);
      const resume = path.join(home, 'projects', 'project-resume', 'resume.jsonl');
      await mkdir(path.dirname(resume), { recursive: true });
      await cp(path.join(home, 'projects', 'project-a', 'session.jsonl'), resume);
      assert.equal((await scanClaude(store)).recordsAdded, 0);
      const original = path.join(home, 'projects', 'project-a', 'session.jsonl');
      const originalText = await readFile(original, 'utf8');
      const originalStat = await stat(original);
      await writeFile(original, `{"type":"mode","sessionId":"session-main-synthetic"}\n${originalText}`);
      const earlier = new Date(originalStat.mtimeMs - 60_000);
      await utimes(original, earlier, earlier);
      const rewritten = await scanClaude(store);
      assert.equal(rewritten.recordsAdded, 0);
      assert.equal(rewritten.filesReRead, 1);
      assert.equal(store.records().length, totals.records);
      await store.close();
    });
  });
});

test('CRLF offsets, partial last lines and file shrink are handled incrementally', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    const project = path.join(home, 'projects', 'project-a');
    await mkdir(project, { recursive: true });
    const sourceLine = (await readFile(path.join(fixtureRoot, 'home', 'projects', 'project-a', 'session.jsonl'), 'utf8')).split('\n')[1] ?? '';
    const file = path.join(project, 'incremental.jsonl');
    await writeFile(file, `${sourceLine}\r\n{partial`);
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      const first = await scanClaude(store);
      assert.equal(first.recordsAdded, 1);
      const cursor = store.database.get<{ byteOffset: number }>('SELECT byteOffset FROM cursors');
      assert.equal(cursor?.byteOffset, Buffer.byteLength(`${sourceLine}\r\n`));
      await writeFile(file, `${sourceLine}\r\n`);
      const shrunk = await scanClaude(store);
      assert.equal(shrunk.filesReRead, 1);
      assert.equal(shrunk.recordsAdded, 0);
      await store.close();
    });
  });
});

test('Claude scan reads a session file in pieces, never whole, with the offsets a whole read gave', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    const project = path.join(home, 'projects', 'project-a');
    await mkdir(project, { recursive: true });
    const file = path.join(project, 'large.jsonl');
    // About 10 MiB of 2 KiB lines with one line longer than a read piece, so lines span pieces; CRLF on one line.
    const lines = Array.from({ length: 5000 }, (_, index) => JSON.stringify({ type: 'user', uuid: `u-${index}`, filler: 'x'.repeat(2000) }));
    lines.splice(2500, 0, JSON.stringify({ type: 'user', uuid: 'long', filler: 'y'.repeat(1_100_000) }));
    lines[10] = `${lines[10]}\r`;
    await writeFile(file, `${lines.join('\n')}\n`);
    const size = (await stat(file)).size;
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      try {
        const before = process.memoryUsage().arrayBuffers;
        let highest = before;
        const insertRawEvent = store.insertRawEvent.bind(store);
        store.insertRawEvent = (event) => {
          highest = Math.max(highest, process.memoryUsage().arrayBuffers);
          insertRawEvent(event);
        };
        const result = await scanClaude(store);
        assert.equal(result.unparsedLines, 0);
        let at = 0;
        const expected = lines.map((line) => { const offset = at; at += Buffer.byteLength(line) + 1; return offset; });
        const offsets = store.database.all<{ sourceOffset: number }>('SELECT sourceOffset FROM rawEvents ORDER BY sourceOffset')
          .map((row) => row.sourceOffset);
        assert.deepEqual(offsets, expected);
        assert.equal(store.getCursor(hashValue(file))?.byteOffset, size);
        const held = highest - before;
        assert.ok(held < 6 * 1024 * 1024, `held ${(held / 1048576).toFixed(1)} MiB of Buffers reading a ${(size / 1048576).toFixed(1)} MiB file`);
      } finally { await store.close(); }
    });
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

test('Claude scan skips a file whose read fails part-way, reads the others and says so, as a failed whole read did', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    const project = path.join(home, 'projects', 'project-a');
    await mkdir(project, { recursive: true });
    const sourceLine = (await readFile(path.join(fixtureRoot, 'home', 'projects', 'project-a', 'session.jsonl'), 'utf8')).split('\n')[1] ?? '';
    const record = (name: string, index: number) => sourceLine.replace('message-synthetic-1', `message-${name}-${index}`).replace('request-synthetic-1', `request-${name}-${index}`);
    // a and c are read in one piece; b is about 2.7 MiB, so its second piece is read past READ_CHUNK_BYTES and fails.
    const small = (name: string) => Array.from({ length: 3 }, (_, index) => record(name, index));
    const large = Array.from({ length: 2500 }, (_, index) => record('b', index));
    await writeFile(path.join(project, 'a.jsonl'), `${small('a').join('\n')}\n`);
    await writeFile(path.join(project, 'b.jsonl'), `${large.join('\n')}\n`);
    await writeFile(path.join(project, 'c.jsonl'), `${small('c').join('\n')}\n`);
    const firstPieceLines = large.reduce((count, line, index) => {
      const end = large.slice(0, index + 1).reduce((sum, item) => sum + Buffer.byteLength(item) + 1, 0);
      return end <= READ_CHUNK_BYTES ? count + 1 : count;
    }, 0);
    assert.ok(firstPieceLines > 0 && firstPieceLines < large.length);
    const rows = (store: Awaited<ReturnType<typeof openStore>>, file: string) => ({
      rawEvents: store.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM rawEvents WHERE sourceFile = ?', [hashValue(file)])?.count,
      records: store.records().filter((row) => row.sourceFile === hashValue(file)).length,
      cursor: store.getCursor(hashValue(file))?.byteOffset,
    });
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      try {
        let failedReads = 0;
        await withFileHandlePatch(path.join(project, 'a.jsonl'), (prototype) => {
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
          const result = await scanClaude(store);
          assert.equal(failedReads, 1);
          assert.equal(result.filesSeen, 3);
          assert.equal(result.filesSkipped, 1);
          assert.equal(result.cursorsAdvanced, 2);
        });
        for (const name of ['a', 'c']) {
          const file = path.join(project, `${name}.jsonl`);
          assert.deepEqual(rows(store, file), { rawEvents: 3, records: 3, cursor: (await stat(file)).size });
        }
        // The part-read file keeps no cursor; the lines of its first piece stay as raw events and records, written as
        // a whole read writes them, and the next scan reads the file again from where its cursor was.
        const partial = path.join(project, 'b.jsonl');
        assert.deepEqual(rows(store, partial), { rawEvents: firstPieceLines, records: firstPieceLines, cursor: undefined });
        const next = await scanClaude(store);
        assert.equal(next.filesSkipped, 0);
        assert.equal(next.recordsAdded, large.length - firstPieceLines);
        assert.equal(next.recordsUpdated, 0);
        assert.deepEqual(rows(store, partial), { rawEvents: large.length, records: large.length, cursor: (await stat(partial)).size });
      } finally { await store.close(); }
    });
  });
});

test('Claude scan closes the file handle when it throws between open and read', { skip: process.platform === 'win32' && 'no list of open descriptors on Windows' }, async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    const project = path.join(home, 'projects', 'project-a');
    await mkdir(project, { recursive: true });
    const file = path.join(project, 'session.jsonl');
    await writeFile(file, `${JSON.stringify({ type: 'user', uuid: 'u-1' })}\n`);
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      try {
        const descriptors = await openDescriptors();
        const getCursor = store.getCursor.bind(store);
        store.getCursor = () => { throw new Error('cursor lookup failed'); };
        try {
          await assert.rejects(scanClaude(store), /cursor lookup failed/);
        } finally { store.getCursor = getCursor; }
        assert.equal(await openDescriptors(), descriptors, 'the handle opened for the one session file was not closed');
      } finally { await store.close(); }
    });
  });
});

test('Claude scan closes the file handle when a line\'s own processing throws', { skip: process.platform === 'win32' && 'no list of open descriptors on Windows' }, async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    const project = path.join(home, 'projects', 'project-a');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, 'session.jsonl'), `${JSON.stringify({ type: 'user', uuid: 'u-1' })}\n`);
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      try {
        const descriptors = await openDescriptors();
        const insertRawEvent = store.insertRawEvent.bind(store);
        store.insertRawEvent = () => { throw new Error('raw event insert failed'); };
        try {
          await assert.rejects(scanClaude(store), /raw event insert failed/);
        } finally { store.insertRawEvent = insertRawEvent; }
        assert.equal(await openDescriptors(), descriptors, 'the handle opened for the one session file was not closed');
      } finally { await store.close(); }
    });
  });
});

// Every row a scan stores, with the store's random machine id left out, so two stores can be compared.
const storedRows = (store: Awaited<ReturnType<typeof openStore>>) => ({
  rawEvents: store.database.all('SELECT * FROM rawEvents ORDER BY vendor, sourceFile, sourceOffset'),
  records: store.database.all<Record<string, unknown>>('SELECT * FROM records ORDER BY id').map((row) => ({ ...row, machineId: 'machine' })),
  cursors: store.database.all('SELECT * FROM cursors ORDER BY sourceFile'),
});

test('Claude scan of a file that grows after its first read ends, after the next scan, equal to a clean scan of the final file', async () => {
  await withTempFolder(async (folder) => {
    const home = path.join(folder, 'claude');
    const project = path.join(home, 'projects', 'project-a');
    await mkdir(project, { recursive: true });
    const sourceLine = (await readFile(path.join(fixtureRoot, 'home', 'projects', 'project-a', 'session.jsonl'), 'utf8')).split('\n')[1] ?? '';
    const lines = Array.from({ length: 6 }, (_, index) => sourceLine.replace('message-synthetic-1', `message-grow-${index}`).replace('request-synthetic-1', `request-grow-${index}`));
    const final = Buffer.from(`${lines.join('\n')}\n`);
    // When the scan opens the file it holds two lines and half the third; the rest lands just after the first read.
    const cut = Buffer.byteLength(`${lines[0]}\n${lines[1]}\n`) + Math.floor(Buffer.byteLength(lines[2]!) / 2);
    const file = path.join(project, 'growing.jsonl');
    await writeFile(file, final.subarray(0, cut));
    await withConfig(home, async () => {
      const store = await openStore({ storeOverride: path.join(folder, 'store') });
      const clean = await openStore({ storeOverride: path.join(folder, 'clean-store') });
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
        }, async () => { await scanClaude(store); });
        assert.equal(appended, true);
        await scanClaude(store);
        assert.equal((await stat(file)).size, final.length);
        await scanClaude(clean);
        assert.equal(store.records().length, lines.length);
        assert.deepEqual(storedRows(store), storedRows(clean));
      } finally { await store.close(); await clean.close(); }
    });
  });
});
