import assert from 'node:assert/strict';
import { appendFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { prepareCursorFixture } from './cursor-fixture.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixtureRoot = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', '3.30.14');

interface RawEvent {
  vendor: string;
  sourceFile: string;
  sourceOffset: number;
  sniffedVersion: string;
  readerVersion: string;
  eventKind: string;
  becameRecord: boolean;
  envelope: string;
}

interface CursorLineContext {
  machineId: string;
  relativeFile: string;
  sourceFile: string;
  sourceOffset: number;
}

interface CursorRecord {
  id: string;
  vendor: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  readerVersion: string;
}

type CursorLineResult =
  | { kind: 'ignore'; version?: string }
  | { kind: 'unknown'; version: string }
  | { kind: 'record'; version: string; ambiguous: boolean; record: CursorRecord };

interface EngineModule {
  hashValue(value: string): string;
  parseCursorLine(line: string, context: CursorLineContext): CursorLineResult;
  openStore(options: { storeOverride: string }): Promise<{
    machineId: string;
    records(): CursorRecord[];
    rawEvents(): RawEvent[];
    insertRawEvent(event: RawEvent): void;
    upsertRecord(record: CursorRecord): 'added' | 'updated' | 'unchanged' | 'keptNewer';
    close(): Promise<void>;
  }>;
  reparseRawEvents(
    store: unknown,
    versions: { claude: string; codex: string; cursor: string },
    options: { cursorLineParser(line: string, context: CursorLineContext): unknown },
  ): Promise<{ attempted: number; eventsConverted: number; recordsAdded: number; recordsUpdated: number; remaining: number }>;
}

test('Cursor unknown token lines are retained and re-parsed after a reader upgrade', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root);
    const { cursorHome } = fixture;
    const storeFolder = path.join(root, 'store');
    const source = path.join(cursorHome, 'logs', '20261110T091500', 'window1_wb0', 'exthost',
      'anysphere.cursor-always-local', 'synthetic-a.log');
    const sourceOffset = (await readFile(source)).byteLength;
    const relativeFile = '20261110T091500/window1_wb0/exthost/anysphere.cursor-always-local/synthetic-a.log';
    const textSentinel = 'synthetic-private-message-sentinel';
    const pathSentinel = '/synthetic/private/workspace-sentinel';
    const unknownLine = '2026-11-10 09:27:00.000 [info] ' + JSON.stringify({
      level: 'debug',
      key: 'synthetic.future-usage',
      message: textSentinel,
      metadata: {
        inputTokens: '40',
        outputTokens: '6',
        cacheReadTokens: '4',
        cacheWriteTokens: '2',
        usedTokens: '42',
        maxTokens: '400000',
        client_version: '3.30.14',
        cwd: pathSentinel,
      },
    });
    await appendFile(source, `${unknownLine}\n`);
    const env = {
      ...fixture.env,
      TZ: 'Europe/London',
    };
    const scan = spawnSync(process.execPath, [bin, 'scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], {
      encoding: 'utf8',
      env: spawnEnv(env),
    });
    assert.equal(scan.status, 0, scan.stderr);
    const totals = JSON.parse(await readFile(path.join(fixtureRoot, 'totals.json'), 'utf8')) as {
      records: number;
      inputTokens: number;
      outputTokens: number;
    };
    const summary = (JSON.parse(scan.stdout) as { vendors: Array<{ recordsAdded: number; unknownEvents: number }> }).vendors[0];
    assert.equal(summary?.recordsAdded, totals.records);
    assert.equal(summary?.unknownEvents, 1);

    for (const file of await readdir(storeFolder)) {
      if (!file.startsWith('store.db')) continue;
      const bytes = await readFile(path.join(storeFolder, file));
      assert.equal(bytes.includes(Buffer.from(textSentinel)), false, `${textSentinel} found in ${file}`);
      assert.equal(bytes.includes(Buffer.from(pathSentinel)), false, `${pathSentinel} found in ${file}`);
    }

    const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
    const store = await engine.openStore({ storeOverride: storeFolder });
    try {
      const cursorRecords = store.records().filter((record) => record.vendor === 'cursor');
      assert.equal(cursorRecords.length, totals.records);
      assert.equal(cursorRecords.reduce((sum, record) => sum + record.inputTokens, 0), totals.inputTokens);
      assert.equal(cursorRecords.reduce((sum, record) => sum + record.outputTokens, 0), totals.outputTokens);
      const raw = store.rawEvents().filter((event) => event.vendor === 'cursor');
      assert.equal(raw.length, 1);
      assert.equal(raw[0]?.sourceFile, engine.hashValue(source));
      assert.equal(raw[0]?.sourceOffset, sourceOffset);
      assert.equal(raw[0]?.sniffedVersion, '3.30.14');
      assert.equal(raw[0]?.readerVersion, 'cursor-1');
      assert.equal(raw[0]?.eventKind, 'cursor-token-line');
      assert.equal(Boolean(raw[0]?.becameRecord), false);
      const storedEnvelope = JSON.parse(raw[0]?.envelope ?? '');

      const nextReader = (line: string, context: CursorLineContext): CursorLineResult => {
        const prefix = line.slice(0, line.indexOf('{'));
        const value = JSON.parse(line.slice(prefix.length)) as { metadata: Record<string, string> };
        const parsed = engine.parseCursorLine(`${prefix}${JSON.stringify({
          metadata: { ...value.metadata, modelName: 'synthetic-model-future' },
        })}`, context);
        if (parsed.kind !== 'record') return parsed;
        return { ...parsed, record: {
          ...parsed.record,
          id: `cursor:log:${engine.hashValue(context.relativeFile)}:${engine.hashValue(line)}`,
          readerVersion: 'cursor-2',
        } };
      };
      const reread = nextReader(unknownLine, {
        machineId: store.machineId,
        relativeFile,
        sourceFile: engine.hashValue(source),
        sourceOffset,
      });
      assert.equal(reread.kind, 'record');
      if (reread.kind !== 'record') return;
      assert.equal(store.upsertRecord(reread.record), 'added');

      const reparse = await engine.reparseRawEvents(store,
        { claude: 'claude-2', codex: 'codex-2', cursor: 'cursor-2' }, {
          cursorLineParser: nextReader,
        });
      assert.deepEqual(reparse, { attempted: 1, eventsConverted: 1, recordsAdded: 0, recordsUpdated: 0, remaining: 0 });
      assert.equal(store.rawEvents().some((event) => event.vendor === 'cursor'), false);
      const after = store.records().filter((record) => record.vendor === 'cursor');
      assert.equal(after.length, totals.records + 1);
      assert.deepEqual(storedEnvelope, {
        prefix: '2026-11-10 09:27:00.000 [info] ',
        metadata: {
          inputTokens: '40',
          outputTokens: '6',
          cacheReadTokens: '4',
          cacheWriteTokens: '2',
          usedTokens: '42',
          maxTokens: '400000',
          client_version: '3.30.14',
        },
        relativeFileHash: engine.hashValue(relativeFile),
        lineHash: engine.hashValue(unknownLine),
      });
      const converted = after.find((record) => record.model === 'synthetic-model-future');
      assert.equal(converted?.readerVersion, 'cursor-2');
      assert.equal((converted as { id?: string } | undefined)?.id,
        `cursor:log:${engine.hashValue(relativeFile)}:${engine.hashValue(unknownLine)}`);
      assert.ok(after.reduce((sum, record) => sum + record.inputTokens, 0) >= totals.inputTokens);
      assert.ok(after.reduce((sum, record) => sum + record.outputTokens, 0) >= totals.outputTokens);
    } finally {
      await store.close();
    }
  });
});

test('Cursor legacy raw envelopes keep their existing reparse identity rules', async () => {
  await withTempFolder(async (root) => {
    const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
    const store = await engine.openStore({ storeOverride: path.join(root, 'store') });
    try {
      const prefix = '2026-11-10 09:28:00.000 [info] ';
      const metadata = {
        inputTokens: '20', outputTokens: '3', cacheReadTokens: '2', cacheWriteTokens: '1',
        modelName: 'synthetic-legacy-model', client_version: '3.30.14',
      };
      const rebuiltLine = `${prefix}${JSON.stringify({ metadata })}`;
      const relativeFile = 'synthetic/legacy.log';
      const relativeFileHash = engine.hashValue(relativeFile);
      store.insertRawEvent({
        vendor: 'cursor', sourceFile: 'synthetic-safe-envelope', sourceOffset: 1, sniffedVersion: '3.30.14',
        readerVersion: 'cursor-1', eventKind: 'cursor-token-line', becameRecord: false,
        envelope: JSON.stringify({ prefix, metadata, relativeFileHash }),
      });
      const originalLine = `${prefix}${JSON.stringify({ metadata, futureField: true })}`;
      store.insertRawEvent({
        vendor: 'cursor', sourceFile: 'synthetic-line-envelope', sourceOffset: 2, sniffedVersion: '3.30.14',
        readerVersion: 'cursor-1', eventKind: 'cursor-token-line', becameRecord: false,
        envelope: JSON.stringify({ line: originalLine, relativeFile }),
      });

      const result = await engine.reparseRawEvents(store,
        { claude: 'claude-2', codex: 'codex-2', cursor: 'cursor-2' }, { cursorLineParser: engine.parseCursorLine });
      assert.deepEqual(result, { attempted: 2, eventsConverted: 2, recordsAdded: 2, recordsUpdated: 0, remaining: 0 });
      const ids = new Set(store.records().map((record) => record.id));
      assert.equal(ids.has(`cursor:log:${relativeFileHash}:${engine.hashValue(rebuiltLine)}`), true);
      assert.equal(ids.has(`cursor:log:${relativeFileHash}:${engine.hashValue(originalLine)}`), true);
    } finally {
      await store.close();
    }
  });
});
