// The one repair of stored rows (issues 3, 6, 39, 48 and 50 of the numbered list), through the scan command. What an older
// build left is held here as data, row by row, with the reader versions it carried (claude-2 and codex-2). Nothing here says
// how the repair is done or what it leaves behind to know that it ran: only the rows are compared.
import assert from 'node:assert/strict';
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { usageRow } from '../../engine/src/issue-fixtures.js';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import {
  figures, lineOffsets, minute, plantWrongStore, responseId, sessionFile, sessionMeta, settings, tokenCount, tokensOf, totalId, turnContext, usageRecord,
  writeSession, type Figures, type LoggedLine, type StoredRow, type WrongFile,
} from '../../engine/src/readers/codex/fixtures/growth.js';
import { hashValue, localDay, type Store, type StoreRecord } from '../../engine/src/store/index.js';
import { MACHINE, recordsById, rowsOf, withHome, type Home, type Rows } from './issues-home.js';

interface VendorSummary { vendor: string; recordsAdded: number; recordsUpdated: number; filesReRead: number; filesSkipped: number }

const cwd = '/synthetic/project-repair';
const LAST_DAY = '2026-11-14';

// ---------------------------------------------------------------------------------------------- What the older build left

// Claude, issue 3: a fast response stored as standard, because service_tier was read before speed.
const fastSession = 'session-claude-repair';
const claudeFile = (home: Home): string => path.join(home.claude, 'projects', 'project-repair', `${fastSession}.jsonl`);
const claudeUses: Array<{ name: string; usage: Record<string, unknown>; right: StoreRecord['tier'] }> = [
  { name: 'fast', usage: { service_tier: 'standard', speed: 'fast' }, right: 'fast' },
  { name: 'plain', usage: { service_tier: 'standard', speed: 'standard' }, right: 'standard' },
  { name: 'older', usage: { service_tier: 'standard' }, right: 'standard' },
];
const claudeId = (name: string): string => `claude:message-${name}:request-${name}:0`;

async function plantClaude(home: Home, store: Store): Promise<void> {
  const file = claudeFile(home); const sourceFile = hashValue(file);
  let text = '';
  for (const [index, { name, usage }] of claudeUses.entries()) {
    const at = minute(index); const sourceOffset = Buffer.byteLength(text);
    const figuresLogged = { input_tokens: 1000, output_tokens: 200, ...usage };
    const envelope = { type: 'assistant', uuid: `uuid-${name}`, sessionId: fastSession, requestId: `request-${name}`, timestamp: at, version: '2.1.319' };
    const message = { id: `message-${name}`, role: 'assistant', model: 'claude-opus-4-8', content: [] };
    text += `${JSON.stringify({ ...envelope, message: { ...message, usage: figuresLogged } })}\n`;
    store.upsertRecord(usageRow({ id: claudeId(name), vendor: 'claude', at, machineId: store.machineId, sessionId: fastSession, model: 'claude-opus-4-8', tier: 'standard',
      inputTokens: 1000, outputTokens: 200, readerVersion: 'claude-2', sourceFile, sourceOffset }));
    store.insertRawEvent({ vendor: 'claude', sourceFile, sourceOffset, sniffedVersion: '2.1.319', readerVersion: 'claude-2', eventKind: 'assistant', becameRecord: true,
      envelope: JSON.stringify({ ...envelope, isSidechain: false, message: { ...message, usage: figuresLogged } }) });
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  const details = await stat(file);
  store.putCursor({ sourceFile, size: details.size, mtime: details.mtimeMs, byteOffset: details.size, readerVersion: 'claude-2' });
}

const codexFile = (name: string, lines: LoggedLine[], rows: StoredRow[]): WrongFile =>
  ({ name, lines, wrongFrom: lines.length, version: '0.166.0', right: rows, wrong: [], readings: [], counted: [0, 0, 0] });
const opening = (session: string): LoggedLine[] => [sessionMeta(0, { session, cwd, account: 'account-repair', version: '0.166.0' }), turnContext(1, 'gpt-6-sol', cwd)];
const of = (session: string) => ({ session, cwd, account: 'account-repair', model: 'gpt-6-sol' });

// Codex, issue 6: tokens written to the cache stand in ordinary input as well.
const writes = [figures(3500, 0, 500, 100, 10), figures(4000, 1000, 800, 50, 5), figures(700, 100, 0, 20, 2)];
const writesFile = codexFile('writes', [...opening('session-writes'), ...writes.map((usage, index) => usageRecord(2 + index, `response-w${index}`, usage, 'session-writes'))],
  writes.map((usage, index) => ({ line: 2 + index, id: responseId(`response-w${index}`), tokens: usage, ...of('session-writes') })));
const writeTotal = figures(3500, 0, 500, 100, 10);
const writeTotalsFile = codexFile('write-totals', [...opening('session-write-totals'), tokenCount(2, { total: writeTotal, last: writeTotal })],
  [{ line: 2, id: totalId('session-write-totals', writeTotal), tokens: writeTotal, ...of('session-write-totals') }]);
const writeRows: Record<string, number> = { [responseId('response-w0')]: 3000, [responseId('response-w1')]: 2200, [responseId('response-w2')]: 600, [totalId('session-write-totals', writeTotal)]: 3000 };

// Codex, issue 39: the running totals before the first per-response record have no rows. The third is that record's response.
const turn = (index: number): Figures => figures(1000, 100 * index, 0, 100, 0);
const summed = (upTo: number): Figures => figures(1000 * upTo, 50 * upTo * (upTo + 1), 0, 100 * upTo, 0);
const mixed = 'session-mixed';
const mixedFile = codexFile('mixed', [...opening(mixed), ...[1, 2, 3].map((index) => tokenCount(1 + index, { total: summed(index), last: turn(index) })),
  usageRecord(5, 'response-m3', turn(3), mixed), usageRecord(6, 'response-m4', turn(4), mixed)],
[{ line: 5, id: responseId('response-m3'), tokens: turn(3), ...of(mixed) }, { line: 6, id: responseId('response-m4'), tokens: turn(4), ...of(mixed) }]);

// Codex, issue 48: the total of line 2 came back on line 4 and took its row.
const high = figures(400, 100, 0, 30, 3); const low = figures(100, 20, 0, 10, 1); const rise = figures(300, 80, 0, 20, 2);
const back = 'session-back';
const backFile = codexFile('back', [...opening(back), tokenCount(2, { total: high }), tokenCount(3, { total: low }), tokenCount(4, { total: high })],
  [{ line: 3, id: totalId(back, low), tokens: low, ...of(back) }, { line: 4, id: totalId(back, high), tokens: rise, ...of(back) }]);

// Codex, issue 50, as 0.1.0-rc.3 left it: the same total on lines 2 and 3, and the row holds the second line with no tokens.
const none = figures(0, 0, 0, 0, 0);
const twice = 'session-twice'; const afterTwice = figures(650, 150, 0, 45, 5);
const twiceFile = codexFile('twice', [...opening(twice), tokenCount(2, { total: high }), tokenCount(3, { total: high }), tokenCount(4, { total: afterTwice })],
  [{ line: 3, id: totalId(twice, high), tokens: none, ...of(twice) }, { line: 4, id: totalId(twice, afterTwice), tokens: figures(250, 50, 0, 15, 2), ...of(twice) }]);

// A file that is right as it stands, with the older kind of record.
const well = 'session-well';
const wellFile = codexFile('well', [...opening(well), tokenCount(2, { total: high }), tokenCount(3, { total: afterTwice })],
  [{ line: 2, id: totalId(well, high), tokens: high, ...of(well) }, { line: 3, id: totalId(well, afterTwice), tokens: figures(250, 50, 0, 15, 2), ...of(well) }]);

const target = (home: Home, file: WrongFile): string => sessionFile(home.codex, file.name);
async function plantCodex(home: Home, store: Store, files: WrongFile[]): Promise<void> {
  for (const file of files) {
    await writeSession(target(home, file), file.lines);
    await plantWrongStore(store, target(home, file), file);
  }
}

// ------------------------------------------------------------------------------------------------------------- Comparing

const scan = (home: Home, ...args: string[]): Record<string, VendorSummary> => {
  const result = home.run(['scan', '--json', ...args]);
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries((JSON.parse(result.stdout) as { vendors: VendorSummary[] }).vendors.map((item) => [item.vendor, item]));
};
const heldRows = (home: Home): Promise<Rows> => home.withStore(rowsOf);
const heldRecords = async (home: Home): Promise<Record<string, StoreRecord>> => home.withStore((store) => recordsById(store.records()));

// Each row that differs between two readings of a store, by its key and field.
function changes(before: Rows, after: Rows): string[] {
  const found: string[] = [];
  for (const part of Object.keys(before) as Array<keyof Rows>) {
    const key = (row: Record<string, unknown>): string => String(row.quotaObservationId ?? row.eventDigest ?? row.id ?? `${String(row.sourceFile).slice(0, 8)}@${String(row.sourceOffset)}`);
    const old = new Map(before[part].map((row) => [key(row), row])); const now = new Map(after[part].map((row) => [key(row), row]));
    for (const [id, row] of old) {
      const other = now.get(id);
      if (!other) { found.push(`${part} ${id}: gone`); continue; }
      for (const field of new Set([...Object.keys(row), ...Object.keys(other)])) if (!Object.is(row[field] ?? null, other[field] ?? null)) found.push(`${part} ${id}.${field}`);
    }
    for (const id of now.keys()) if (!old.has(id)) found.push(`${part} ${id}: new`);
  }
  return found.sort();
}

type Tokens = [number, number, number, number, number];
const tokensIn = (row: StoreRecord | undefined): Tokens | undefined => row && [row.inputTokens, row.cacheReadTokens, row.cacheWrite5mTokens + row.cacheWrite1hTokens, row.outputTokens, row.reasoningTokens];
const wantedTokens = (value: Figures): Tokens => [value.input_tokens - value.cached_input_tokens - (value.cache_write_input_tokens ?? 0), value.cached_input_tokens,
  value.cache_write_input_tokens ?? 0, value.output_tokens, value.reasoning_output_tokens];
// The rows of one file as [id, line, tokens], in the order of their lines.
const fileRows = (records: Record<string, StoreRecord>, home: Home, file: WrongFile): unknown[] => {
  const offsets = lineOffsets(file.lines);
  return Object.values(records).filter((row) => row.sourceFile === hashValue(target(home, file)))
    .map((row) => ({ id: row.id, line: offsets.indexOf(row.sourceOffset), at: row.at, tokens: tokensIn(row), session: row.sessionId, model: row.model, reader: row.readerVersion }))
    .sort((left, right) => left.line - right.line);
};
const wantedRow = (session: string, line: number, id: string, value: Figures): unknown =>
  ({ id, line, at: minute(line), tokens: wantedTokens(value), session, model: 'gpt-6-sol', reader: 'codex-2' });
const mendedMixed = [wantedRow(mixed, 2, totalId(mixed, summed(1)), turn(1)), wantedRow(mixed, 3, totalId(mixed, summed(2)), turn(2)),
  wantedRow(mixed, 5, responseId('response-m3'), turn(3)), wantedRow(mixed, 6, responseId('response-m4'), turn(4))];
const mendedBack = [wantedRow(back, 2, totalId(back, high), high), wantedRow(back, 3, totalId(back, low), low), wantedRow(back, 4, `${totalId(back, high)}:2`, rise)];
const mendedTwice = [wantedRow(twice, 2, totalId(twice, high), high), wantedRow(twice, 4, totalId(twice, afterTwice), figures(250, 50, 0, 15, 2))];

// -------------------------------------------------------------------------------------- Issues 3 and 6, from stored events

for (const place of ['in place', 'deleted'] as const) {
  test(`IS3-6-39-48 repair: a fast Claude row and Codex rows with cache writes are put right from stored events, the files ${place}`, async () => {
    await withHome(async (home) => {
      await home.withStore(async (store) => { await plantClaude(home, store); await plantCodex(home, store, [writesFile, writeTotalsFile, wellFile]); });
      if (place === 'deleted') for (const file of [claudeFile(home), ...[writesFile, writeTotalsFile, wellFile].map((item) => target(home, item))]) await rm(file);
      const before = await heldRows(home);
      const summary = scan(home);
      const after = await heldRows(home);
      const records = recordsById(after.records as unknown as StoreRecord[]);
      assert.deepEqual({
        tiers: Object.fromEntries(claudeUses.map(({ name }) => [name, records[claudeId(name)]?.tier])),
        input: Object.fromEntries(Object.keys(writeRows).map((id) => [id, records[id]?.inputTokens])),
        changed: changes(before, after),
        counts: ['claude', 'codex'].map((vendor) => [summary[vendor]?.recordsAdded, summary[vendor]?.recordsUpdated, summary[vendor]?.filesReRead]),
      }, {
        tiers: Object.fromEntries(claudeUses.map(({ name, right }) => [name, right])), input: writeRows,
        changed: [`records ${claudeId('fast')}.tier`, ...Object.keys(writeRows).filter((id) => id !== responseId('response-w2')).map((id) => `records ${id}.inputTokens`)].sort(),
        counts: [[0, 1, 0], [0, 3, 0]],
      });
    });
  });
}

test('IS3-6-39-48 repair: a row whose stored event is gone or could not be read stays as it is', async () => {
  await withHome(async (home) => {
    const lost = responseId('response-w0'); const unread = responseId('response-w1');
    await home.withStore(async (store) => {
      await plantCodex(home, store, [writesFile, writeTotalsFile]);
      const offsets = lineOffsets(writesFile.lines); const sourceFile = hashValue(target(home, writesFile));
      store.database.run('DELETE FROM rawEvents WHERE sourceFile = ? AND sourceOffset = ?', [sourceFile, offsets[2]!]);
      store.insertRawEvent({ vendor: 'codex', sourceFile, sourceOffset: offsets[3]!, sniffedVersion: 'unknown', readerVersion: 'codex-2', eventKind: 'unknown', becameRecord: true,
        envelope: '{"parseError":true,"type":"unknown"}' });
    });
    const before = await heldRecords(home);
    scan(home);
    const after = await heldRecords(home);
    assert.deepEqual([after[lost], after[unread]], [before[lost], before[unread]]);
    // The row beside them is repaired, so the scan did look.
    assert.equal(after[totalId('session-write-totals', writeTotal)]?.inputTokens, 3000);
  });
});

for (const [first, second] of [['claude', 'codex'], ['codex', 'claude']] as const) {
  test(`IS3-6-39-48 repair: a scan of ${first} alone puts its rows right and leaves those of ${second} to the first scan that reads it`, async () => {
    await withHome(async (home) => {
      await home.withStore(async (store) => { await plantClaude(home, store); await plantCodex(home, store, [writesFile, writeTotalsFile]); });
      const state = async (): Promise<Record<string, unknown>> => {
        const records = await heldRecords(home);
        return { claude: records[claudeId('fast')]?.tier === 'fast', codex: Object.entries(writeRows).every(([id, input]) => records[id]?.inputTokens === input) };
      };
      scan(home, '--vendor', first);
      const afterFirst = await state();
      scan(home, '--vendor', second);
      assert.deepEqual([afterFirst, await state()], [{ [first]: true, [second]: false }, { claude: true, codex: true }]);
    });
  });
}

// ----------------------------------------------------------------------------- Issues 39, 48 and 50, from the files again

test('IS3-6-39-48 repair: a session begun on running totals gets its lost rows from its file, and no other file is read again', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => plantCodex(home, store, [mixedFile, wellFile]));
    const before = await heldRecords(home);
    const summary = scan(home).codex;
    const after = await heldRecords(home);
    assert.deepEqual(fileRows(after, home, mixedFile), mendedMixed);
    assert.deepEqual([summary?.recordsAdded, summary?.recordsUpdated, summary?.filesReRead], [2, 0, 1]);
    assert.deepEqual(Object.keys(before).filter((id) => JSON.stringify(after[id]) !== JSON.stringify(before[id])), []);
  });
});

test('IS3-6-39-48 repair: a running total that came back gets its first line\'s row back, and the later line one of its own', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => plantCodex(home, store, [backFile, wellFile]));
    const summary = scan(home).codex;
    assert.deepEqual(fileRows(await heldRecords(home), home, backFile), mendedBack);
    assert.deepEqual([summary?.recordsAdded, summary?.recordsUpdated, summary?.filesReRead], [1, 1, 1]);
  });
});

test('IS50: a row that a running total logged twice left without tokens takes the first line\'s place and figures', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => plantCodex(home, store, [twiceFile, wellFile]));
    const summary = scan(home).codex;
    assert.deepEqual(fileRows(await heldRecords(home), home, twiceFile), mendedTwice);
    assert.deepEqual([summary?.recordsAdded, summary?.recordsUpdated, summary?.filesReRead], [0, 1, 1]);
  });
});

test('IS3-6-39-48 repair: the event of each row that a file gave back is marked as a record', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => plantCodex(home, store, [mixedFile, backFile, twiceFile]));
    scan(home);
    const { rawEvents } = await heldRows(home);
    const marked = (file: WrongFile, lines: number[]): unknown[] => lines.map((line) => Boolean(rawEvents.find((event) =>
      event.sourceFile === hashValue(target(home, file)) && event.sourceOffset === lineOffsets(file.lines)[line])?.becameRecord));
    assert.deepEqual([marked(mixedFile, [2, 3, 5, 6]), marked(backFile, [2, 3, 4]), marked(twiceFile, [2, 4])], [[true, true, true, true], [true, true, true], [true, true]]);
  });
});

test('IS3-6-39-48 repair: rows of issues 39, 48 and 50 whose file is gone keep their loss', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => plantCodex(home, store, [mixedFile, backFile, twiceFile, writeTotalsFile]));
    for (const file of [mixedFile, backFile, twiceFile]) await rm(target(home, file));
    const before = await heldRows(home);
    scan(home);
    // The other file's row is repaired by the same scan, so the scan did look.
    assert.deepEqual(changes(before, await heldRows(home)), [`records ${totalId('session-write-totals', writeTotal)}.inputTokens`]);
  });
});

const canRefuseReads = process.platform !== 'win32' && process.getuid?.() !== 0;
test('IS3-6-39-48 repair: a file that could not be read is tried again by the next scan', { skip: !canRefuseReads && 'no file can be closed to this user' }, async () => {
  await withHome(async (home) => {
    await home.withStore((store) => plantCodex(home, store, [mixedFile, backFile]));
    await chmod(target(home, mixedFile), 0o000);
    const first = scan(home).codex;
    await chmod(target(home, mixedFile), 0o644);
    scan(home);
    assert.equal(first?.filesSkipped, 1);
    const records = await heldRecords(home);
    assert.deepEqual([fileRows(records, home, mixedFile), fileRows(records, home, backFile)], [mendedMixed, mendedBack]);
  });
});

// ------------------------------------------------------------------------------------------------------ All of it at once

const everyFile = [writesFile, writeTotalsFile, mixedFile, backFile, twiceFile, wellFile];
const mended = async (home: Home): Promise<boolean> => {
  const records = await heldRecords(home);
  return records[claudeId('fast')]?.tier === 'fast' && Object.entries(writeRows).every(([id, input]) => records[id]?.inputTokens === input)
    && JSON.stringify([mixedFile, backFile, twiceFile].map((file) => fileRows(records, home, file))) === JSON.stringify([mendedMixed, mendedBack, mendedTwice]);
};

test('IS3-6-39-48 repair: a second scan changes nothing, and a mended file that is archived adds nothing', async () => {
  await withHome(async (home) => {
    await home.withStore(async (store) => { await plantClaude(home, store); await plantCodex(home, store, everyFile); });
    scan(home);
    assert.ok(await mended(home), 'the first scan did not put every row right');
    const once = await heldRows(home);
    const again = scan(home);
    assert.deepEqual(changes(once, await heldRows(home)), []);
    assert.deepEqual(['claude', 'codex'].map((vendor) => [again[vendor]?.recordsAdded, again[vendor]?.recordsUpdated, again[vendor]?.filesReRead]), [[0, 0, 0], [0, 0, 0]]);
    const archive = path.join(home.codex, 'archived_sessions');
    await mkdir(archive, { recursive: true });
    for (const file of [mixedFile, backFile, twiceFile]) await rename(target(home, file), path.join(archive, path.basename(target(home, file))));
    scan(home);
    const counted = (rows: Rows): unknown[] => rows.records.map((row) => [row.id, tokensIn(row as unknown as StoreRecord)]);
    assert.deepEqual(counted(await heldRows(home)), counted(once));
  });
});

test('IS3-6-39-48 repair: no other row changes, whatever its vendor, machine, tier or kind', async () => {
  await withHome(async (home) => {
    const tierFile = codexFile('tiers', [...opening('session-flex'), settings(2, 'gpt-6-sol', 'flex'), usageRecord(3, 'response-flex', figures(900, 100, 0, 40, 4), 'session-flex')],
      [{ line: 3, id: responseId('response-flex'), tokens: figures(900, 100, 0, 40, 4), ...of('session-flex') }]);
    const planted = await home.withStore(async (store) => {
      await plantClaude(home, store);
      await plantCodex(home, store, [...everyFile, tierFile]);
      const from = (file: string, line: number) => ({ sourceFile: hashValue(file), sourceOffset: line });
      // Rows another machine's export brought in: they name the same lines as wrong rows of this machine, and are as wrong.
      const others: StoreRecord[] = [
        usageRow({ id: 'claude:message-imported:request-imported:0', vendor: 'claude', at: minute(0), machineId: 'machine-other', model: 'claude-opus-4-8', inputTokens: 1000, outputTokens: 200, ...from(claudeFile(home), 0) }),
        usageRow({ id: responseId('response-imported'), vendor: 'codex', at: minute(2), machineId: 'machine-other', model: 'gpt-6-sol', ...tokensOf(writes[0]!), ...from(target(home, writesFile), lineOffsets(writesFile.lines)[2]!) }),
        usageRow({ id: 'cursor:log:one:line', vendor: 'cursor', at: minute(20), machineId: MACHINE, readerVersion: 'cursor-1', model: 'gpt-6-sol', inputTokens: 500, cacheWrite5mTokens: 100 }),
        usageRow({ id: 'claude:message-no-event:request-no-event:0', vendor: 'claude', at: minute(21), machineId: MACHINE, model: 'claude-opus-4-8', inputTokens: 70 }),
      ];
      for (const row of others) store.upsertRecord(row);
      store.insertRawEvent({ vendor: 'cursor', sourceFile: hashValue('/synthetic/cursor'), sourceOffset: 0, sniffedVersion: 'unknown', readerVersion: 'cursor-1', eventKind: 'cursor-token-line', becameRecord: true, envelope: '{}' });
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'claude', machineId: MACHINE, accountId: null, windowLabel: '5h', windowMinutes: 300, usedPercent: 12, resetsAt: null,
        observedAt: minute(22), scope: 'all-models', source: 'statusline' }));
      store.putReceipt({ id: 'r-000000000000000000000001', inputsHash: 'made-up', body: '{"schema":"aiplanaudit.receipt.v1","kind":"quota","options":{}}', createdAt: minute(23) });
      store.insertCorrection({ id: 'correction-one', sourceHash: 'made-up', vendor: 'codex', localDay: localDay(minute(1)), model: 'gpt-6-sol', category: 'unknown', tokenDelta: 1, costMicroUnitsDelta: 1,
        reason: 'made up', author: 'user', createdAt: minute(24) });
      store.database.run(`INSERT INTO cursorBilledUsage (eventDigest, at, kind, model, maxModeBoolean, cacheWriteTokens, inputTokens, cacheReadTokens, outputTokens, totalTokens, billedAmount, free)
        VALUES ('digest-one', ?, 'Included', 'gpt-6-sol', 0, 1, 2, 3, 4, 10, '0.10', 0)`, [`${LAST_DAY}T10:25:00.000Z`]);
      return rowsOf(store);
    });
    scan(home);
    const after = await heldRows(home);
    const event = (file: WrongFile, line: number): string => `rawEvents ${hashValue(target(home, file)).slice(0, 8)}@${lineOffsets(file.lines)[line]!}.becameRecord`;
    // A changed row's own fields, and the mark on the events that became records, are the whole list.
    const rewritten = (id: string): (text: string) => boolean => (text) => text.startsWith(`records ${id}.`);
    const allowed = [rewritten(totalId(back, high)), rewritten(totalId(twice, high)), (text: string): boolean => [event(mixedFile, 2), event(mixedFile, 3), event(backFile, 2), event(twiceFile, 2), event(twiceFile, 3)].includes(text)];
    const found = changes(planted, after);
    assert.deepEqual(found.filter((text) => !allowed.some((fits) => fits(text))), [
      `records ${claudeId('fast')}.tier`, ...Object.keys(writeRows).filter((id) => id !== responseId('response-w2')).map((id) => `records ${id}.inputTokens`),
      `records ${totalId(mixed, summed(1))}: new`, `records ${totalId(mixed, summed(2))}: new`, `records ${totalId(back, high)}:2: new`].sort());
  });
});

test('IS3-6-39-48 repair: a scan that is stopped halfway leaves the store as it was, and the next one puts it right', async () => {
  await withHome(async (home) => {
    // The store refuses the write of one row, so what the scan did before it must be undone.
    const last = totalId('session-write-totals', writeTotal);
    await home.withStore(async (store) => {
      await plantClaude(home, store);
      await plantCodex(home, store, everyFile);
      const stop = `WHEN OLD.id = '${last}' BEGIN SELECT RAISE(ABORT, 'stopped halfway'); END;`;
      store.database.exec(`CREATE TRIGGER stopUpdate BEFORE UPDATE ON records ${stop} CREATE TRIGGER stopDelete BEFORE DELETE ON records ${stop}`);
    });
    const before = await heldRows(home);
    const stopped = home.run(['scan', '--json']);
    assert.match(stopped.stderr, /stopped halfway/, 'the scan never came to the row that the store refuses');
    assert.notEqual(stopped.status, 0);
    assert.deepEqual(changes(before, await heldRows(home)), []);
    await home.withStore((store) => { store.database.exec('DROP TRIGGER stopUpdate; DROP TRIGGER stopDelete;'); });
    scan(home);
    assert.ok(await mended(home), 'the scan after the stopped one did not put every row right');
  });
});
