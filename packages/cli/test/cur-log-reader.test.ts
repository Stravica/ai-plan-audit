import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { prepareCursorFixture } from './cursor-fixture.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixtureRoot = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', '3.30.14');
const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'usedTokens', 'maxTokens'];
const metadataKeys = ['action', 'arch', 'cacheReadTokens', 'cacheWriteTokens', 'channel', 'client_version', 'harness_revision',
  'inputTokens', 'layout', 'loop', 'maxTokens', 'modelName', 'module_channel', 'module_version', 'outputTokens', 'platform',
  'serving', 'usedTokens'].sort().join(',');

interface CursorSummary {
  vendor: 'cursor'; filesSeen: number; recordsAdded: number; recordsUpdated: number; unknownEvents: number;
  unknownByKind: Record<string, number>; unparsedLines: number; cursorsAdvanced: number; filesReRead: number;
  versions: string[]; readableHomes: number; earliestLogDate: string | null; ambiguousTimes: number;
}

interface EngineModule {
  CURSOR_READER_VERSION: string;
  isUnknownEvent(vendor: string, kind: string): boolean;
  cursorLocationTable(input: { platform: 'darwin' | 'linux' | 'win32'; home: string; tmpdir: string; env: NodeJS.ProcessEnv }):
    Array<{ path: string; verification: string; readByThisVersion: boolean }>;
  hashValue(value: string): string;
  openStore(options: { storeOverride: string }): Promise<{
    records(): Array<Record<string, unknown>>;
    database: { all<T>(sql: string, params?: unknown[]): T[]; run(sql: string, params?: unknown[]): unknown };
    close(): Promise<void>;
  }>;
  scanCursor(store: unknown, env: NodeJS.ProcessEnv, existing?: ReadonlySet<string>, options?: { home?: string }): Promise<CursorSummary>;
}

const shape = (value: string): string => value.replace(/[A-Za-z]/g, 'a').replace(/\d/g, '9');

async function fixtureLogFiles(): Promise<string[]> {
  const logs = path.join(fixtureRoot, 'home', 'logs');
  const entries: string[] = [];
  for await (const entry of (await import('node:fs/promises')).glob('**/anysphere.cursor-always-local/*.log', { cwd: logs })) entries.push(entry);
  return entries.map((entry) => path.join(logs, entry)).sort();
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(env) });
}

test('Cursor log scan keeps a final prefix until the record is fully appended', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root, { copyFixture: false });
    const sourceFolder = path.join(fixture.cursorHome, 'logs', '20261105T120000', 'window1', 'exthost',
      'anysphere.cursor-always-local');
    const source = path.join(sourceFolder, 'synthetic-partial.log');
    const storeFolder = path.join(root, 'store');
    const prefix = '2026-11-05 12:00:00.';
    const payload = JSON.stringify({ level: 'debug', message: 'Synthetic partial record for reader tests', metadata: {
      inputTokens: '20', outputTokens: '7', cacheReadTokens: '3', cacheWriteTokens: '2', usedTokens: '27',
      maxTokens: '400000', modelName: 'synthetic-model-partial', client_version: '3.30.14',
    } });
    await mkdir(sourceFolder, { recursive: true });
    await writeFile(source, prefix);

    const first = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], fixture.env);
    assert.equal(first.status, 0, first.stderr);
    assert.equal((JSON.parse(first.stdout) as { vendors: CursorSummary[] }).vendors[0]?.recordsAdded, 0);

    await appendFile(source, `000 [debug] ${payload}\n`);
    const second = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], fixture.env);
    assert.equal(second.status, 0, second.stderr);
    assert.equal((JSON.parse(second.stdout) as { vendors: CursorSummary[] }).vendors[0]?.recordsAdded, 1);

    const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
    const store = await engine.openStore({ storeOverride: storeFolder });
    const records = store.records();
    assert.equal(records.length, 1);
    assert.deepEqual({
      inputTokens: records[0]?.inputTokens,
      outputTokens: records[0]?.outputTokens,
      cacheReadTokens: records[0]?.cacheReadTokens,
      cacheWrite5mTokens: records[0]?.cacheWrite5mTokens,
    }, { inputTokens: 17, outputTokens: 7, cacheReadTokens: 3, cacheWrite5mTokens: 2 });
    await store.close();
  });
});

test('Cursor log scan reads a same-size replacement from the beginning', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root, { copyFixture: false });
    const sourceFolder = path.join(fixture.cursorHome, 'logs', '20261105T120000', 'window1', 'exthost',
      'anysphere.cursor-always-local');
    const source = path.join(sourceFolder, 'synthetic-replaced.log');
    const storeFolder = path.join(root, 'store');
    const line = (at: string, inputTokens: string, outputTokens: string, modelName: string): string =>
      `${at} [debug] ${JSON.stringify({ level: 'debug', message: 'Synthetic replacement record for reader test', metadata: {
        inputTokens, outputTokens, cacheReadTokens: '3', cacheWriteTokens: '2', usedTokens: '27',
        maxTokens: '400000', modelName, client_version: '3.30.14',
      } })}\n`;
    const original = line('2026-11-05 12:00:00.000', '20', '07', 'synthetic-model-original');
    const replacement = line('2026-11-05 12:01:00.000', '40', '09', 'synthetic-model-replaced');
    assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(original));
    await mkdir(sourceFolder, { recursive: true });
    await writeFile(source, original);
    await utimes(source, new Date('2026-11-05T12:00:00.000Z'), new Date('2026-11-05T12:00:00.000Z'));

    const first = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], fixture.env);
    assert.equal(first.status, 0, first.stderr);
    assert.equal((JSON.parse(first.stdout) as { vendors: CursorSummary[] }).vendors[0]?.recordsAdded, 1);

    await writeFile(source, replacement);
    await utimes(source, new Date('2026-11-05T12:01:00.000Z'), new Date('2026-11-05T12:01:00.000Z'));
    const second = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], fixture.env);
    assert.equal(second.status, 0, second.stderr);
    assert.equal((JSON.parse(second.stdout) as { vendors: CursorSummary[] }).vendors[0]?.recordsAdded, 1);

    const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
    const store = await engine.openStore({ storeOverride: storeFolder });
    const records = store.records();
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((record) => record.model).sort(), ['synthetic-model-original', 'synthetic-model-replaced']);
    assert.equal(new Set(records.map((record) => record.id)).size, 2);
    await store.close();
  });
});

test('Cursor fixture logs scan through the built CLI with exact structure, cursors and local-time handling', async () => {
  const totals = JSON.parse(await readFile(path.join(fixtureRoot, 'totals.json'), 'utf8')) as Record<string, number | string>;
  const tokenBearing: Array<{ file: string; lines: string[] }> = [];
  for (const file of await fixtureLogFiles()) {
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    const matching = lines.filter((line) => {
      const brace = line.indexOf('{');
      if (brace < 0) return false;
      try {
        const parsed = JSON.parse(line.slice(brace)) as { metadata?: Record<string, unknown> };
        return parsed.metadata !== undefined && tokenFields.some((field) => field in (parsed.metadata ?? {}));
      } catch { return false; }
    });
    if (matching.length > 0) tokenBearing.push({ file, lines: matching });
  }
  assert.equal(tokenBearing.length, totals.files);
  const idsByFile: Array<Set<string>> = [];
  for (const item of tokenBearing) {
    const ids = new Set<string>();
    for (const line of item.lines) {
      const brace = line.indexOf('{');
      const parsed = JSON.parse(line.slice(brace)) as { level: unknown; message: unknown; metadata: Record<string, unknown> };
      assert.equal(shape(line.slice(0, brace)), '9999-99-99 99:99:99.999 [aaaa] ');
      assert.equal(Object.keys(parsed.metadata).sort().join(','), metadataKeys);
      assert.equal(parsed.level, 'debug');
      assert.equal(String(parsed.message).length, 43);
      for (const field of tokenFields) assert.equal(typeof parsed.metadata[field], 'string', field);
      for (const field of ['requestId', 'conversationId', 'composerId', 'generationUUID']) {
        const value = parsed.metadata[field];
        if (typeof value === 'string') ids.add(`${field}:${value}`);
      }
    }
    idsByFile.push(ids);
  }
  assert.deepEqual([...idsByFile[0] ?? []].filter((id) => idsByFile[1]?.has(id)), []);

  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root);
    const { cursorHome, home, tmpdir } = fixture;
    const storeFolder = path.join(root, 'store');
    const env = {
      ...fixture.env,
      TZ: 'Europe/London',
    };

    const first = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(first.status, 0, first.stderr);
    const firstDocument = JSON.parse(first.stdout) as { vendors: CursorSummary[] };
    const firstSummary = firstDocument.vendors[0];
    assert.ok(firstSummary);
    assert.equal(firstSummary.recordsAdded, totals.records);
    assert.equal(firstSummary.unknownEvents, totals.unknownEvents);
    assert.equal(firstSummary.unparsedLines, totals.unparsedLines);
    assert.equal(firstSummary.earliestLogDate, totals.earliestLogDate);
    assert.equal(firstSummary.ambiguousTimes, 1);
    assert.deepEqual(firstSummary.versions, ['3.30.14']);
    assert.equal(firstSummary.readableHomes, 1);

    const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
    assert.equal(engine.CURSOR_READER_VERSION, 'cursor-1');
    assert.equal(engine.isUnknownEvent('cursor', 'usage'), false);
    assert.equal(engine.isUnknownEvent('cursor', 'cursor-token-line'), true);
    let store = await engine.openStore({ storeOverride: storeFolder });
    let records = store.records();
    assert.equal(records.length, totals.records);
    assert.equal(records.reduce((sum, row) => sum + Number(row.inputTokens), 0), totals.inputTokens);
    assert.equal(records.reduce((sum, row) => sum + Number(row.cacheReadTokens), 0), totals.cacheReadTokens);
    assert.equal(records.reduce((sum, row) => sum + Number(row.cacheWrite5mTokens), 0), totals.cacheWriteTokens);
    assert.equal(records.reduce((sum, row) => sum + Number(row.outputTokens), 0), totals.outputTokens);
    assert.ok(records.every((row) => typeof row.sessionId === 'string' && row.sessionId.length > 0 && row.reasoningTokens === 0));
    const ambiguous = records.find((row) => row.at === '2026-10-25T00:30:00.000Z');
    assert.ok(ambiguous);
    assert.equal(ambiguous.model, 'synthetic-model-a');

    const source = path.join(cursorHome, 'logs', '20261110T091500', 'window1_wb0', 'exthost',
      'anysphere.cursor-always-local', 'synthetic-a.log');
    const sourceLines = (await readFile(source, 'utf8')).trimEnd().split('\n');
    const relative = ['20261110T091500', 'window1_wb0', 'exthost', 'anysphere.cursor-always-local', 'synthetic-a.log'].join('/');
    assert.equal(ambiguous.id, `cursor:log:${engine.hashValue(relative)}:${engine.hashValue(sourceLines[0] as string)}`);
    assert.equal(ambiguous.sourceFile, engine.hashValue(source));
    await store.close();

    const second = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(second.status, 0, second.stderr);
    assert.equal((JSON.parse(second.stdout) as { vendors: CursorSummary[] }).vendors[0]?.recordsAdded, 0);

    const layoutless = '2026-11-10 09:23:00.000 [debug] ' + JSON.stringify({ level: 'debug', key: 'synthetic.layoutless',
      message: 'Synthetic usage event for reader tests only', metadata: { inputTokens: '30', outputTokens: '4',
        cacheReadTokens: '10', cacheWriteTokens: '2', usedTokens: '34', maxTokens: '400000', modelName: 'synthetic-model-c',
        client_version: '3.30.14' } });
    const badValue = '2026-11-10 09:24:00.000 [debug] {"metadata":{"inputTokens":"not-numeric","outputTokens":"4","cacheReadTokens":"1","cacheWriteTokens":"0","modelName":"synthetic-model-c"}}';
    const noModel = '2026-11-10 09:25:00.000 [debug] {"metadata":{"inputTokens":"9","outputTokens":"4","cacheReadTokens":"1","cacheWriteTokens":"0"}}';
    const malformed = '2026-11-10 09:26:00.000 [debug] {"metadata":{"inputTokens":"9"';
    await appendFile(source, `${layoutless}\n${badValue}\n${noModel}\n${malformed}\nSynthetic plain text after append\n`);
    const appended = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(appended.status, 0, appended.stderr);
    const appendedSummary = (JSON.parse(appended.stdout) as { vendors: CursorSummary[] }).vendors[0];
    assert.equal(appendedSummary?.recordsAdded, 1);
    assert.equal(appendedSummary?.unknownEvents, 3);
    assert.equal(appendedSummary?.unknownByKind['cursor-token-line'], 3);
    assert.equal(appendedSummary?.unparsedLines, 0);
    store = await engine.openStore({ storeOverride: storeFolder });
    records = store.records();
    assert.equal(records.at(-1)?.model, 'synthetic-model-c');

    const sourceCursor = store.database.all<{ sourceFile: string }>('SELECT sourceFile FROM cursors WHERE sourceFile = ?', [engine.hashValue(source)])[0];
    assert.ok(sourceCursor);
    store.database.run("UPDATE cursors SET readerVersion = 'cursor-0' WHERE sourceFile = ?", [sourceCursor.sourceFile]);
    store.database.run("UPDATE records SET readerVersion = 'cursor-0' WHERE sourceFile = ?", [sourceCursor.sourceFile]);
    await store.close();
    const upgrade = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(upgrade.status, 0, upgrade.stderr);
    assert.equal((JSON.parse(upgrade.stdout) as { vendors: CursorSummary[] }).vendors[0]?.filesReRead, 1);
    const afterUpgrade = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal((JSON.parse(afterUpgrade.stdout) as { vendors: CursorSummary[] }).vendors[0]?.filesReRead, 0);

    const textResult = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder], env);
    assert.equal(textResult.status, 0, textResult.stderr);
    assert.match(textResult.stdout, /cursor: 4 files seen, 0 records added, .*earliest log date 2026-10-25/);

    const optionStore = await engine.openStore({ storeOverride: path.join(root, 'option-store') });
    const optionSummary = await engine.scanCursor(optionStore, env, undefined, { home: cursorHome });
    assert.equal(optionSummary.recordsAdded, Number(totals.records) + 1);
    await optionStore.close();

    const platformInput = (platform: 'darwin' | 'linux' | 'win32') => ({ platform, home, tmpdir, env });
    assert.ok(engine.cursorLocationTable(platformInput('darwin')).every((row) => row.readByThisVersion));
    assert.ok(engine.cursorLocationTable(platformInput('linux')).every((row) => row.readByThisVersion));
    assert.ok(engine.cursorLocationTable(platformInput('win32')).every((row) => row.readByThisVersion && row.verification === 'unprobed'));

    const missingFixture = await prepareCursorFixture(path.join(root, 'missing'), { copyFixture: false });
    const missing = runCli(['scan', '--vendor', 'cursor', '--store', path.join(root, 'missing-store')], missingFixture.env);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /cursor: no source folder found/);
  });
});

test('Cursor scan joins its records without loading every record in the store', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root);
    const storeFolder = path.join(root, 'store');
    const first = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], fixture.env);
    assert.equal(first.status, 0, first.stderr);
    type JoinSummary = CursorSummary & { recordsSeenForJoin: number; joinedRecords: number; equalityMatches: number;
      conversations: number; conversationsWithoutTokens: number };
    const expected = (JSON.parse(first.stdout) as { vendors: JoinSummary[] }).vendors[0];
    assert.ok(expected && expected.recordsSeenForJoin > 0, 'the fixture has no Cursor records to join');

    const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href) as EngineModule;
    const store = await engine.openStore({ storeOverride: storeFolder });
    try {
      const sessionsBefore = store.database.all<{ id: string; sessionId: string }>(
        "SELECT id, sessionId FROM records WHERE vendor = 'cursor' ORDER BY id");
      let wholeStoreReads = 0;
      store.records = () => { wholeStoreReads += 1; throw new Error('scanCursor loaded every record in the store'); };
      const summary = await engine.scanCursor(store, fixture.env, new Set(sessionsBefore.map((row) => row.id)),
        { home: fixture.cursorHome }) as JoinSummary;
      assert.equal(wholeStoreReads, 0);
      for (const key of ['recordsSeenForJoin', 'joinedRecords', 'equalityMatches', 'conversations', 'conversationsWithoutTokens'] as const) {
        assert.equal(summary[key], expected[key], key);
      }
      assert.deepEqual(store.database.all<{ id: string; sessionId: string }>(
        "SELECT id, sessionId FROM records WHERE vendor = 'cursor' ORDER BY id"), sessionsBefore);
    } finally {
      await store.close();
    }
  });
});
