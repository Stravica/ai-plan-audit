// Issues 19, 37, 38, 39, 40, 48 and 67 of the numbered list, at the Codex reader. How the reader finds what it needs is not
// asserted anywhere: each test compares what the store holds after a scan.
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { usageRow } from '../../issue-fixtures.js';
import { makeReceiptFromFacts } from '../../receipts/index.js';
import { foldReportData } from '../../report.js';
import { hashValue, openStore, type Store } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import {
  figures, growSession, lineOffsets, message, minute, openMachineStore, responseId, sessionFile, sessionMeta, tokenCount, totalId, turnContext,
  usageRecord, writeSession, type Figures, type LoggedLine,
} from './fixtures/growth.js';
import { scanCodex } from './read.js';

const session = 'session-issues';
const cwd = '/synthetic/project-issues';
const opening = (version = '0.166.0'): LoggedLine[] => [sessionMeta(0, { session, cwd, version }), turnContext(1, 'gpt-5', cwd)];
const line = (at: number, type: string, payload: Record<string, unknown> = {}): LoggedLine =>
  ({ event: { timestamp: minute(at), type, payload }, stored: { type } });

async function withCodex(run: (input: { codexHome: string; store: Store; scan: () => ReturnType<typeof scanCodex> }) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const store = await openMachineStore(path.join(root, 'store'));
    try { await run({ codexHome, store, scan: () => scanCodex(store, { HOME: root, CODEX_HOME: codexHome }) }); } finally { await store.close(); }
  });
}

// --------------------------------------------------------------------------------------------------------------- IS19

const byLineType = ['dynamic_tools_updated', 'inter_agent_communication', 'inter_agent_communication_metadata', 'retained_context', 'security_risk_score', 'realtime_item'];
const byPayload: Record<string, string[]> = {
  event_msg: ['turn_started', 'turn_complete', 'thread_goal_updated', 'thread_rolled_back', 'user_message', 'agent_message', 'agent_reasoning', 'agent_reasoning_raw_content',
    'entered_review_mode', 'exited_review_mode', 'patch_apply_end', 'context_compacted', 'mcp_tool_call_end', 'web_search_end', 'image_generation_end', 'sub_agent_activity'],
  response_item: ['agent_message', 'local_shell_call', 'tool_search_call', 'tool_search_output', 'web_search_call', 'image_generation_call', 'configuration_update', 'compaction',
    'compaction_summary', 'context_compaction'],
};

test('IS19: the kinds Codex writes without usage are known, by line type or by payload', async () => {
  await withCodex(async ({ codexHome, scan }) => {
    const lines = [...opening(), ...byLineType.map((type) => line(2, type)), ...byLineType.map((type) => line(3, type, { type: 'made_up_payload' })),
      ...Object.entries(byPayload).flatMap(([type, payloads]) => payloads.map((payload) => line(4, type, { type: payload })))];
    await writeSession(sessionFile(codexHome, 'kinds'), lines);
    assert.deepEqual((await scan()).unknownByKind, {});
  });
});

test('IS19: any other kind is unknown and counted by its name, the one that carries usage included, and its events are kept', async () => {
  await withCodex(async ({ codexHome, store, scan }) => {
    const lines = [...opening(), line(2, 'event_msg', { type: 'raw_response_completed' }), line(3, 'made_up_line'), line(4, 'event_msg', { type: 'made_up_event' }),
      line(5, 'event_msg', { type: 'made_up_event' }), line(6, 'response_item', { type: 'user_message' })];
    await writeSession(sessionFile(codexHome, 'kinds'), lines);
    const summary = await scan();
    assert.deepEqual(summary.unknownByKind, { 'event_msg/raw_response_completed': 1, made_up_line: 1, 'event_msg/made_up_event': 2, 'response_item/user_message': 1 });
    assert.equal(summary.unknownEvents, 5);
    assert.equal(store.rawEvents().length, lines.length);
  });
});

// --------------------------------------------------------------------------------------------------------- IS37, IS38

test('IS37: each stored event has the Codex version of its own file, and unknown where the file names none', async () => {
  await withCodex(async ({ codexHome, store, scan }) => {
    const versions: Record<string, string | undefined> = { a: '0.152.0', b: '0.166.0', c: '0.152.0', d: undefined, e: '0.166.0' };
    for (const [name, version] of Object.entries(versions)) {
      const start = version ? [sessionMeta(0, { session: `session-${name}`, cwd, version })] : [];
      await writeSession(sessionFile(codexHome, name), [...start, turnContext(1, 'gpt-5', cwd), message(2)]);
    }
    await scan();
    const got = Object.fromEntries(Object.keys(versions).map((name) => {
      const sourceFile = hashValue(sessionFile(codexHome, name));
      return [name, [...new Set(store.rawEvents().filter((event) => event.sourceFile === sourceFile).map((event) => event.sniffedVersion))]];
    }));
    assert.deepEqual(got, { a: ['0.152.0'], b: ['0.166.0'], c: ['0.152.0'], d: ['unknown'], e: ['0.166.0'] });
  });
});

test('IS38: a parent session spelt parentSessionId is read, as the other two spellings are', async () => {
  await withCodex(async ({ codexHome, store, scan }) => {
    for (const spelling of ['parentSessionId', 'parent_session_id', 'forked_from_id']) {
      const child = `child-${spelling}`;
      await writeSession(sessionFile(codexHome, child), [line(0, 'session_meta', { session_id: child, id: child, cwd, cli_version: '0.166.0', [spelling]: `parent-${spelling}` }),
        turnContext(1, 'gpt-5', cwd), usageRecord(2, `response-${spelling}`, figures(100, 0, 0, 10, 0), child)]);
    }
    await scan();
    assert.deepEqual(Object.fromEntries(store.records().map((row) => [row.sessionId, row.parentSessionId])),
      { 'child-parentSessionId': 'parent-parentSessionId', 'child-parent_session_id': 'parent-parent_session_id', 'child-forked_from_id': 'parent-forked_from_id' });
  });
});

// --------------------------------------------------------------------------------------------------------- IS39, IS48

interface Counted { id: string; line: number; tokens: [number, number, number] }

// What a store holds after the file was scanned at each stop and then whole.
async function countedAt(lines: LoggedLine[], stops: number[]): Promise<Counted[]> {
  let rows: Counted[] = [];
  await withCodex(async ({ codexHome, store, scan }) => {
    const file = sessionFile(codexHome, 'issues');
    let written = 0;
    for (const stop of [...stops, lines.length]) {
      if (written === 0) await writeSession(file, lines.slice(0, stop)); else await growSession(file, lines.slice(written, stop));
      written = stop;
      await scan();
    }
    const offsets = lineOffsets(lines);
    rows = store.records().map((row): Counted => ({ id: row.id, line: offsets.indexOf(row.sourceOffset), tokens: [row.inputTokens, row.cacheReadTokens, row.outputTokens] }))
      .sort((left, right) => left.line - right.line);
  });
  return rows;
}
// One scan, and a scan before and after each cut: every one that does not leave the wanted rows, by its cut.
async function wrongCuts(lines: LoggedLine[], wanted: Counted[]): Promise<Record<string, Counted[]>> {
  const wrong: Record<string, Counted[]> = {};
  for (const stops of [[], ...lines.slice(1).map((_, index) => [index + 1])]) {
    const got = await countedAt(lines, stops);
    if (JSON.stringify(got) !== JSON.stringify(wanted)) wrong[stops.length === 0 ? 'one scan' : `cut after line ${stops[0]}`] = got;
  }
  return wrong;
}
const tokens = (value: Figures): [number, number, number] => [value.input_tokens - value.cached_input_tokens, value.cached_input_tokens, value.output_tokens];

// Four responses of 1,100 tokens each: 1,000 in, 100 out. The third is logged on two lines.
const turn = (index: number): Figures => figures(1000, 100 * index, 0, 100, 0);
const summed = (upTo: number): Figures => figures(1000 * upTo, 50 * upTo * (upTo + 1), 0, 100 * upTo, 0);
const asTotal = (at: number, index: number): Counted => ({ id: totalId(session, summed(index)), line: at, tokens: tokens(turn(index)) });
const asResponse = (at: number, index: number): Counted => ({ id: responseId(`response-${index}`), line: at, tokens: tokens(turn(index)) });
const total = (at: number, index: number, last = true): LoggedLine => tokenCount(at, { total: summed(index), ...(last ? { last: turn(index) } : {}) });
const response = (at: number, index: number): LoggedLine => usageRecord(at, `response-${index}`, turn(index), session);

test('IS39: a session begun on running totals counts them up to its first per-response record, and a response logged on both lines once', async () => {
  const lines = [...opening(), total(2, 1), total(3, 2), total(4, 3), response(5, 3), response(6, 4), total(7, 4)];
  assert.deepEqual(await wrongCuts(lines, [asTotal(2, 1), asTotal(3, 2), asResponse(5, 3), asResponse(6, 4)]), {});
});

test('IS39: three responses, one of them logged on two lines, are 3,300 tokens and not 4,400', async () => {
  const lines = [...opening(), total(2, 1), total(3, 2), response(4, 2), response(5, 3)];
  const sum = (await countedAt(lines, [])).reduce((all, row) => all + row.tokens[0] + row.tokens[1] + row.tokens[2], 0);
  assert.equal(sum, 3300);
});

test('IS39: other lines may stand between a running total and the record of the same response', async () => {
  const lines = [...opening(), total(2, 1), total(3, 2), message(4), line(5, 'made_up_line'), response(6, 2), response(7, 3)];
  assert.deepEqual(await wrongCuts(lines, [asTotal(2, 1), asResponse(6, 2), asResponse(7, 3)]), {});
});

test('IS39: after a new turn_context the record is another response, so both count', async () => {
  const lines = [...opening(), total(2, 1), total(3, 2), turnContext(4, 'gpt-5', cwd), usageRecord(5, 'response-3', turn(2), session), response(6, 4)];
  assert.deepEqual(await wrongCuts(lines, [asTotal(2, 1), asTotal(3, 2), { ...asResponse(5, 3), tokens: tokens(turn(2)) }, asResponse(6, 4)]), {});
});

test('IS39: a running total without a last-turn figure, or with another one, stays beside the record', async () => {
  const cases = { without: [...opening(), total(2, 1, false), total(3, 2, false), response(4, 2), response(5, 3)],
    another: [...opening(), total(2, 1), total(3, 2), response(4, 3), response(5, 4)] };
  assert.deepEqual({ without: await wrongCuts(cases.without, [asTotal(2, 1), asTotal(3, 2), asResponse(4, 2), asResponse(5, 3)]),
    another: await wrongCuts(cases.another, [asTotal(2, 1), asTotal(3, 2), asResponse(4, 3), asResponse(5, 4)]) }, { without: {}, another: {} });
});

test('IS39: a file with running totals alone, and one with per-response records alone, are read as before', async () => {
  const totals = [...opening('0.152.0'), total(2, 1), total(3, 2), total(4, 3)];
  const records = [...opening(), response(2, 1), response(3, 2), response(4, 3)];
  assert.deepEqual({ totals: await wrongCuts(totals, [asTotal(2, 1), asTotal(3, 2), asTotal(4, 3)]),
    records: await wrongCuts(records, [asResponse(2, 1), asResponse(3, 2), asResponse(4, 3)]) }, { totals: {}, records: {} });
});

test('IS48: a running total that comes back after another one is a record of its own, and the first keeps its id', async () => {
  const high = figures(400, 100, 0, 30, 3); const low = figures(100, 20, 0, 10, 1);
  const rise = figures(300, 80, 0, 20, 2);
  const highId = totalId(session, high); const lowId = totalId(session, low);
  const row = (at: number, id: string, value: Figures): Counted => ({ id, line: at, tokens: tokens(value) });
  const twice = [...opening('0.152.0'), tokenCount(2, { total: high }), tokenCount(3, { total: low }), tokenCount(4, { total: high })];
  const again = [...twice, tokenCount(5, { total: low }), tokenCount(6, { total: high })];
  const withLast = [...opening('0.152.0'), tokenCount(2, { total: high, last: high }), tokenCount(3, { total: low, last: low }), tokenCount(4, { total: high, last: rise })];
  const three = [row(2, highId, high), row(3, lowId, low), row(4, `${highId}:2`, rise)];
  assert.deepEqual({
    twice: await wrongCuts(twice, three), withLast: await wrongCuts(withLast, three),
    again: await wrongCuts(again, [...three, row(5, `${lowId}:2`, low), row(6, `${highId}:3`, rise)]),
  }, { twice: {}, withLast: {}, again: {} });
});

test('IS48: a running total logged twice in a row is still one record', async () => {
  const high = figures(400, 100, 0, 30, 3);
  const lines = [...opening('0.152.0'), tokenCount(2, { total: high }), tokenCount(3, { total: high })];
  assert.deepEqual(await wrongCuts(lines, [{ id: totalId(session, high), line: 2, tokens: tokens(high) }]), {});
});

// --------------------------------------------------------------------------------------------------------------- IS67

const bothLines = [...opening(), total(2, 1), total(3, 2), response(4, 2), response(5, 3)];
const inArchive = (codexHome: string): string => path.join(codexHome, 'archived_sessions', 'rollout-issues.jsonl');
const places: Array<[title: string, movedTo: (codexHome: string) => string]> = [
  ['moved to archived_sessions', inArchive],
  ['moved to archived_sessions and compressed', (codexHome) => `${inArchive(codexHome)}.zst`],
  ["moved to another day's folder", (codexHome) => path.join(codexHome, 'sessions', '2026', '11', '15', 'rollout-issues.jsonl')],
];
async function moveSession(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  if (!to.endsWith('.zst')) { await rename(from, to); return; }
  await writeFile(to, zstdCompressSync(await readFile(from)));
  await rm(from);
}
const countedRows = (store: Store): Counted[] => {
  const offsets = lineOffsets(bothLines);
  return store.records().map((row): Counted => ({ id: row.id, line: offsets.indexOf(row.sourceOffset), tokens: [row.inputTokens, row.cacheReadTokens, row.outputTokens] }))
    .sort((left, right) => left.line - right.line);
};
const everything = (store: Store): unknown => ({ records: store.records(), events: store.rawEvents() });

for (const [title, movedTo] of places) {
  test(`IS67: a response whose running total was stored counts once after its file is ${title}`, async () => {
    await withCodex(async ({ codexHome, store, scan }) => {
      const file = sessionFile(codexHome, 'issues'); const moved = movedTo(codexHome);
      await writeSession(file, bothLines.slice(0, 4));
      await scan();
      assert.deepEqual(countedRows(store), [asTotal(2, 1), asTotal(3, 2)], 'the first scan did not store both totals');
      await growSession(file, bothLines.slice(4));
      await moveSession(file, moved);
      await scan();
      const rows = countedRows(store);
      assert.deepEqual(rows, [asTotal(2, 1), asResponse(4, 2), asResponse(5, 3)]);
      assert.equal(rows.reduce((all, row) => all + row.tokens[0] + row.tokens[1] + row.tokens[2], 0), 3300);
      // The line of the total that went is stored under the old name and the new; neither says that it is a record.
      const gone = lineOffsets(bothLines)[3];
      const marks = store.rawEvents().filter((event) => event.sourceOffset === gone).map((event) => [event.sourceFile, Boolean(event.becameRecord)]);
      assert.deepEqual(Object.fromEntries(marks), { [hashValue(file)]: false, [hashValue(moved)]: false });
      const once = everything(store);
      const again = await scan();
      assert.deepEqual([again.recordsAdded, again.recordsUpdated], [0, 0]);
      assert.deepEqual(everything(store), once);
    });
  });

  test(`IS67: another session's running total with the same figures stays when a file is ${title}`, async () => {
    await withCodex(async ({ codexHome, store, scan }) => {
      const file = sessionFile(codexHome, 'issues'); const other = 'session-other'; const otherFile = sessionFile(codexHome, 'other');
      await writeSession(file, bothLines.slice(0, 4));
      await writeSession(otherFile, [sessionMeta(0, { session: other, cwd, version: '0.166.0' }), turnContext(1, 'gpt-5', cwd), total(2, 1), total(3, 2)]);
      await scan();
      const others = () => store.records().filter((row) => row.sessionId === other);
      const before = others();
      assert.deepEqual(before.map((row) => row.id), [totalId(other, summed(1)), totalId(other, summed(2))]);
      await growSession(file, bothLines.slice(4));
      await moveSession(file, movedTo(codexHome));
      await scan();
      assert.deepEqual(others(), before);
      assert.deepEqual(store.rawEvents().filter((event) => event.sourceFile === hashValue(otherFile)).map((event) => Boolean(event.becameRecord)), [false, false, true, true]);
    });
  });
}

// --------------------------------------------------------------------------------------------------------------- IS40

test('IS40: two sets of records with the same rows and totals have two receipt ids', async () => {
  const receiptOf = async (parts: number[]): Promise<{ id: string; rows: unknown; total: unknown }> => {
    let made: { id: string; rows: unknown; total: unknown } | undefined;
    await withTempFolder(async (root) => {
      await (await openMachineStore(root)).close();
      const store = await openStore({ storeOverride: root });
      try {
        for (const [index, inputTokens] of parts.entries()) store.insertRecord(usageRow({ id: `part-${index}`, vendor: 'codex', at: minute(index), sessionId: session, inputTokens, outputTokens: 1000, sourceOffset: index }));
        const options = { by: 'day', tree: false } as const;
        const folded = foldReportData(store, options);
        const receipt = makeReceiptFromFacts(folded.document, options, folded.receiptFacts);
        made = { id: receipt.id, rows: folded.document.rows, total: receipt.total };
      } finally { await store.close(); }
    });
    return made!;
  };
  const even = await receiptOf([4000, 4000]); const uneven = await receiptOf([2000, 6000]);
  assert.deepEqual([uneven.rows, uneven.total], [even.rows, even.total], 'the two reports are not alike');
  assert.notEqual(uneven.id, even.id);
  assert.equal((await receiptOf([4000, 4000])).id, even.id);
});
