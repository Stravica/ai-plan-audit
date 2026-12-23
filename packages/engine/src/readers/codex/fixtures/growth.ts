// Synthetic Codex session files for the growing-file tests (SC8 to SC10), and the store an earlier build left for them.
// An earlier build read each later part of a grown file with no session, account, project, model, tier or previous
// total. What it stored is written here as data, line by line, with the reader version it carried (codex-2); nothing
// here calls the reader. Every session, account and folder is made up.
import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeQuotaObservation, windowLabel } from '../../../quota/index.js';
import { hashValue, localDay, openStore, type QuotaObservation, type RawEvent, type Store, type StoreRecord } from '../../../store/index.js';

type Fields = Record<string, unknown>;

// One log line, and the envelope the store keeps for it.
export interface LoggedLine { event: Fields; stored: Fields }

// 10:00 to 10:59 UTC is one and the same day in every zone CI runs the suite in.
export const minute = (value: number): string => `2026-11-14T10:${String(value).padStart(2, '0')}:00.000Z`;

export interface Figures {
  input_tokens: number; cached_input_tokens: number; cache_write_input_tokens?: number;
  output_tokens: number; reasoning_output_tokens: number; total_tokens?: number;
}

export const figures = (input: number, cached: number, cacheWrite: number, output: number, reasoning: number): Figures => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: cacheWrite,
  output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output,
});

export const withoutCacheWrite = (value: Figures): Figures => ({
  input_tokens: value.input_tokens, cached_input_tokens: value.cached_input_tokens,
  output_tokens: value.output_tokens, reasoning_output_tokens: value.reasoning_output_tokens,
  total_tokens: value.total_tokens ?? 0,
});

const storedFigures = (value: Figures): Fields => ({
  input_tokens: value.input_tokens, cached_input_tokens: value.cached_input_tokens,
  cache_write_input_tokens: value.cache_write_input_tokens ?? 0, output_tokens: value.output_tokens,
  reasoning_output_tokens: value.reasoning_output_tokens, total_tokens: value.total_tokens ?? 0,
});

const envelope = (fields: Fields): Fields => ({
  type: 'unknown', payloadType: null, timestamp: null, ordinal: 0, sessionId: null, threadId: null, turnId: null,
  rootTurnId: null, responseId: null, cliVersion: null, originator: null, source: null, parentSessionId: null,
  forkedFromId: null, model: null, serviceTier: null, accountHash: null, projectKey: null, rateLimits: null, ...fields,
});

// The stored envelope lists the three usage fields just before the rate limits, and only where the line has them.
const envelopeText = (stored: Fields): string => {
  const { rateLimits, usage, totalUsage, lastUsage, ...rest } = envelope(stored);
  return JSON.stringify({ ...rest, usage, totalUsage, lastUsage, rateLimits });
};

export const projectOf = (folder: string): string => hashValue(folder);

export interface SessionInput { session: string; cwd: string; account?: string; parent?: string; forkedFrom?: string; version: string }

export function sessionMeta(at: number, input: SessionInput): LoggedLine {
  return {
    event: { timestamp: minute(at), type: 'session_meta', payload: { session_id: input.session, id: input.session,
      ...(input.parent ? { parent_session_id: input.parent } : {}), ...(input.forkedFrom ? { forked_from_id: input.forkedFrom } : {}),
      cwd: input.cwd, cli_version: input.version, ...(input.account ? { creator_account_id: input.account } : {}) } },
    stored: { type: 'session_meta', timestamp: minute(at), sessionId: input.session, cliVersion: input.version,
      parentSessionId: input.parent ?? null, forkedFromId: input.forkedFrom ?? null,
      accountHash: input.account ? hashValue(input.account) : null, projectKey: projectOf(input.cwd) },
  };
}

export const turnContext = (at: number, model: string, cwd: string): LoggedLine => ({
  event: { timestamp: minute(at), type: 'turn_context', payload: { cwd, model } },
  stored: { type: 'turn_context', timestamp: minute(at), model, projectKey: projectOf(cwd) },
});

export const settings = (at: number, model: string, serviceTier: string): LoggedLine => ({
  event: { timestamp: minute(at), type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model, service_tier: serviceTier } } },
  stored: { type: 'event_msg', payloadType: 'thread_settings_applied', timestamp: minute(at), model, serviceTier },
});

export const message = (at: number): LoggedLine => ({
  event: { timestamp: minute(at), type: 'response_item', payload: { type: 'message' } },
  stored: { type: 'response_item', payloadType: 'message', timestamp: minute(at) },
});

// A per-response usage record. The session is on the line itself only where the case gives one.
export const usageRecord = (at: number, response: string, usage: Figures, session?: string): LoggedLine => ({
  event: { timestamp: minute(at), type: 'token_usage_record', payload: { ...(session ? { session_id: session } : {}), response_id: response, usage } },
  stored: { type: 'token_usage_record', timestamp: minute(at), sessionId: session ?? null, responseId: response, usage: storedFigures(usage) },
});

export interface LimitWindow { used_percent: number; window_minutes: number; resets_at?: number }

export const limit = (percent: number, minutes: number, resetsAt?: number): LimitWindow =>
  ({ used_percent: percent, window_minutes: minutes, ...(resetsAt ? { resets_at: resetsAt } : {}) });

const storedWindow = (value: LimitWindow | undefined): Fields | null => value
  ? { used_percent: value.used_percent, window_minutes: value.window_minutes, resets_at: value.resets_at ?? 0 } : null;

// A token_count line: a running total, its last-turn figure and the limits, each only where the case gives it.
export function tokenCount(at: number, input: { total?: Figures; last?: Figures; limits?: LimitWindow[] }): LoggedLine {
  const [primary, secondary] = input.limits ?? [];
  return {
    event: { timestamp: minute(at), type: 'event_msg', payload: { type: 'token_count',
      info: input.total ? { total_token_usage: input.total, ...(input.last ? { last_token_usage: input.last } : {}) } : null,
      ...(input.limits ? { rate_limits: { primary: primary ?? null, secondary: secondary ?? null } } : {}) } },
    stored: { type: 'event_msg', payloadType: 'token_count', timestamp: minute(at),
      ...(input.total ? { totalUsage: storedFigures(input.total) } : {}), ...(input.last ? { lastUsage: storedFigures(input.last) } : {}),
      rateLimits: input.limits ? { primary: storedWindow(primary), secondary: storedWindow(secondary) } : null },
  };
}

export const fileText = (lines: LoggedLine[]): string => lines.map((line) => `${JSON.stringify(line.event)}\n`).join('');

export const lineOffsets = (lines: LoggedLine[]): number[] =>
  lines.map((_, index) => Buffer.byteLength(fileText(lines.slice(0, index))));

export const sessionFile = (codexHome: string, name: string): string =>
  path.join(codexHome, 'sessions', '2026', '11', '14', `rollout-${name}.jsonl`);

export async function writeSession(file: string, lines: LoggedLine[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, fileText(lines));
}

export const growSession = (file: string, lines: LoggedLine[]): Promise<void> => appendFile(file, fileText(lines));

// The machine id is random for each store and is read when a store is opened, so it is set and the store opened again.
export async function openMachineStore(folder: string, machineId = 'machine-synthetic'): Promise<Store> {
  const first = await openStore({ storeOverride: folder });
  first.database.run("UPDATE meta SET value = ? WHERE key = 'machineId'", [machineId]);
  await first.close();
  return openStore({ storeOverride: folder });
}

export type TokenFields = Pick<StoreRecord, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWrite5mTokens' | 'cacheWrite1hTokens' | 'reasoningTokens'>;

// What the earlier build stored: cache writes stand in ordinary input and again in their own field.
export const tokensOf = (value: Figures): TokenFields => ({
  inputTokens: value.input_tokens - value.cached_input_tokens, outputTokens: value.output_tokens,
  cacheReadTokens: value.cached_input_tokens, cacheWrite5mTokens: value.cache_write_input_tokens ?? 0,
  cacheWrite1hTokens: 0, reasoningTokens: value.reasoning_output_tokens,
});

export const responseId = (response: string): string => `codex:response:${response}`;
// A running total's id holds a hash of the total exactly as its log line spells it.
export const totalId = (session: string, total: Figures): string => `codex:delta:${session}:${hashValue(JSON.stringify(total))}`;

// A stored record, told by its line, its id, its tokens and what the reader knew at that line.
export interface StoredRow {
  line: number; id: string; tokens: Figures; session: string; parent?: string; cwd?: string; account?: string;
  model?: string; tier?: StoreRecord['tier'];
}

// A stored quota reading, told by its line, its window, and the account and model the reader knew at that line.
export interface StoredReading { line: number; window: LimitWindow; account?: string; model?: string }

export interface WrongFile {
  name: string;
  lines: LoggedLine[];
  // The first line of the part that was read with no state.
  wrongFrom: number;
  // Codex version by line, where it is not the file's before wrongFrom and unknown after it.
  versions?: Record<number, string>;
  version: string;
  right: StoredRow[];
  wrong: StoredRow[];
  readings: StoredReading[];
  // The session Codex's own log database holds as priority.
  prioritySession?: string;
  // What one clean scan counts over the whole file: input less cache reads and cache writes, cache read, output.
  counted: [number, number, number];
}

const timeOf = (line: LoggedLine): string => line.event.timestamp as string;

export function storedRecord(row: StoredRow, file: Pick<WrongFile, 'lines'>, sourceFile: string, machineId: string): StoreRecord {
  const at = timeOf(file.lines[row.line]!);
  return {
    id: row.id, vendor: 'codex', machineId, accountId: row.account ? hashValue(row.account) : null, sessionId: row.session,
    parentSessionId: row.parent ?? null, projectKey: row.cwd ? projectOf(row.cwd) : null, model: row.model ?? null,
    tier: row.tier ?? 'standard', ...tokensOf(row.tokens), at, localDay: localDay(at), readerVersion: 'codex-2',
    sourceFile, sourceOffset: lineOffsets(file.lines)[row.line]!,
  };
}

export function storedReading(reading: StoredReading, file: Pick<WrongFile, 'lines'>, machineId: string): QuotaObservation {
  const { used_percent: usedPercent, window_minutes: windowMinutes, resets_at: resetsAt } = reading.window;
  return makeQuotaObservation({ vendor: 'codex', machineId, accountId: reading.account ? hashValue(reading.account) : null,
    windowLabel: windowLabel(windowMinutes), windowMinutes, usedPercent, resetsAt: resetsAt ? new Date(resetsAt * 1000).toISOString() : null,
    observedAt: timeOf(file.lines[reading.line]!), scope: reading.model ?? 'all-models', source: 'rollout' });
}

export function storedEvents(file: WrongFile, sourceFile: string): RawEvent[] {
  const offsets = lineOffsets(file.lines);
  const became = new Set([...file.right, ...file.wrong].map((row) => row.line));
  return file.lines.map(({ stored }, index) => ({
    vendor: 'codex', sourceFile, sourceOffset: offsets[index]!,
    sniffedVersion: file.versions?.[index] ?? (index < file.wrongFrom ? file.version : 'unknown'), readerVersion: 'codex-2',
    eventKind: stored.payloadType ? `${String(stored.type)}/${String(stored.payloadType)}` : String(stored.type),
    becameRecord: became.has(index), envelope: envelopeText(stored),
  }));
}

// Writes what the earlier build left for one file: its records, readings, raw events and saved position. The file is on
// disk with these lines, so its size and time are the ones that build saw.
export async function plantWrongStore(store: Store, target: string, file: WrongFile): Promise<void> {
  const sourceFile = hashValue(target);
  for (const row of [...file.right, ...file.wrong]) store.upsertRecord(storedRecord(row, file, sourceFile, store.machineId));
  for (const reading of file.readings) store.insertQuotaObservation(storedReading(reading, file, store.machineId));
  for (const event of storedEvents(file, sourceFile)) store.insertRawEvent(event);
  const details = await stat(target);
  store.putCursor({ sourceFile, size: details.size, mtime: details.mtimeMs, byteOffset: details.size, readerVersion: 'codex-2' });
}

const FIVE_HOURS = 300;
const WEEK = 10_080;
const RESET = 1_794_660_000;

const usageA = figures(400, 100, 0, 30, 3);
const totalA = usageA;
const totalB = figures(650, 150, 0, 45, 5);
const lastB = figures(250, 50, 0, 15, 2);
const totalC = figures(900, 250, 50, 60, 9);
const lastC = figures(250, 100, 50, 15, 4);
const lowTotal = figures(100, 20, 0, 10, 1);
const afterLow = figures(300, 60, 0, 25, 3);
const sinceLow = figures(200, 40, 0, 15, 2);

// Per-response records; the fast tier comes from a settings line. The second wrong record has its model again, from a
// turn-context line in the later part.
const perResponse: WrongFile = (() => {
  const session = 'session-per-response'; const account = 'account-per-response'; const parent = 'session-parent';
  const cwd = '/synthetic/project-per-response'; const known = { session, account, parent, cwd, model: 'gpt-5', tier: 'fast' as const };
  const usage = [figures(1000, 200, 0, 100, 10), figures(1500, 500, 100, 120, 30), figures(700, 300, 0, 80, 20)];
  return {
    name: 'per-response', version: '0.166.0', wrongFrom: 5,
    lines: [
      sessionMeta(0, { session, cwd, account, parent, version: '0.166.0' }),
      turnContext(1, 'gpt-5', cwd),
      settings(2, 'gpt-5', 'priority'),
      usageRecord(3, 'response-p1', usage[0]!, session),
      tokenCount(4, { limits: [limit(10, FIVE_HOURS, RESET)] }),
      usageRecord(5, 'response-p2', usage[1]!, session),
      tokenCount(6, { limits: [limit(12, FIVE_HOURS, RESET), limit(3, WEEK)] }),
      turnContext(7, 'gpt-6-sol', cwd),
      usageRecord(8, 'response-p3', usage[2]!, session),
      tokenCount(9, { limits: [limit(14, FIVE_HOURS, RESET)] }),
    ],
    right: [{ line: 3, id: responseId('response-p1'), tokens: usage[0]!, ...known }],
    wrong: [{ line: 5, id: responseId('response-p2'), tokens: usage[1]!, session: 'unknown' },
      { line: 8, id: responseId('response-p3'), tokens: usage[2]!, session: 'unknown', cwd, model: 'gpt-6-sol' }],
    readings: [{ line: 4, window: limit(10, FIVE_HOURS, RESET), account, model: 'gpt-5' },
      { line: 6, window: limit(12, FIVE_HOURS, RESET) }, { line: 6, window: limit(3, WEEK) },
      { line: 9, window: limit(14, FIVE_HOURS, RESET), model: 'gpt-6-sol' }],
    counted: [2100, 1000, 300],
  };
})();

// Running totals with a last-turn figure: the wrong records have the right tokens and no identity.
const runningTotals: WrongFile = (() => {
  const session = 'session-totals'; const account = 'account-totals'; const cwd = '/synthetic/project-totals';
  return {
    name: 'running totals', version: '0.152.0', wrongFrom: 3,
    lines: [
      sessionMeta(0, { session, cwd, account, version: '0.152.0' }),
      turnContext(1, 'gpt-5', cwd),
      tokenCount(2, { total: totalA, last: usageA, limits: [limit(20, FIVE_HOURS, RESET)] }),
      tokenCount(3, { total: totalB, last: lastB, limits: [limit(22, FIVE_HOURS, RESET), limit(4, WEEK)] }),
      tokenCount(4, { total: totalC, last: lastC }),
    ],
    right: [{ line: 2, id: totalId(session, totalA), tokens: usageA, session, account, cwd, model: 'gpt-5' }],
    wrong: [{ line: 3, id: totalId('unknown', totalB), tokens: lastB, session: 'unknown' },
      { line: 4, id: totalId('unknown', totalC), tokens: lastC, session: 'unknown' }],
    readings: [{ line: 2, window: limit(20, FIVE_HOURS, RESET), account, model: 'gpt-5' },
      { line: 3, window: limit(22, FIVE_HOURS, RESET) }, { line: 3, window: limit(4, WEEK) }],
    counted: [600, 250, 60],
  };
})();

// Running totals alone: the first wrong record holds the whole total in place of the difference. The total goes down
// and up again after it.
const totalsWithoutLast: WrongFile = (() => {
  const session = 'session-no-last'; const account = 'account-no-last'; const cwd = '/synthetic/project-no-last';
  return {
    name: 'running totals without a last-turn figure', version: '0.152.0', wrongFrom: 3,
    lines: [
      sessionMeta(0, { session, cwd, account, version: '0.152.0' }),
      turnContext(1, 'gpt-5', cwd),
      tokenCount(2, { total: totalA }),
      tokenCount(3, { total: totalB }),
      tokenCount(4, { total: lowTotal }),
      tokenCount(5, { total: afterLow }),
    ],
    right: [{ line: 2, id: totalId(session, totalA), tokens: totalA, session, account, cwd, model: 'gpt-5' }],
    wrong: [{ line: 3, id: totalId('unknown', totalB), tokens: totalB, session: 'unknown' },
      { line: 4, id: totalId('unknown', lowTotal), tokens: lowTotal, session: 'unknown' },
      { line: 5, id: totalId('unknown', afterLow), tokens: sinceLow, session: 'unknown' }],
    readings: [],
    counted: [740, 210, 70],
  };
})();

// Running totals whose log line leaves out cache_write_input_tokens: the stored envelope holds a 0 for it, so a hash
// made from the envelope is not the hash in the record's id.
const totalsWithoutCacheWrite: WrongFile = (() => {
  const session = 'session-no-cache-write'; const account = 'account-no-cache-write'; const cwd = '/synthetic/project-no-cache-write';
  const [first, second, third] = [totalA, totalB, figures(900, 250, 0, 60, 9)].map(withoutCacheWrite) as [Figures, Figures, Figures];
  return {
    name: 'running totals without cache_write_input_tokens', version: '0.152.0', wrongFrom: 3,
    lines: [
      sessionMeta(0, { session, cwd, account, version: '0.152.0' }),
      turnContext(1, 'gpt-5', cwd),
      tokenCount(2, { total: first }),
      tokenCount(3, { total: second }),
      tokenCount(4, { total: third }),
    ],
    right: [{ line: 2, id: totalId(session, first), tokens: first, session, account, cwd, model: 'gpt-5' }],
    wrong: [{ line: 3, id: totalId('unknown', second), tokens: second, session: 'unknown' },
      { line: 4, id: totalId('unknown', third), tokens: figures(250, 100, 0, 15, 4), session: 'unknown' }],
    readings: [],
    counted: [650, 250, 60],
  };
})();

// Both kinds for each response, scanned three times: the second scan read only a running total, so its response was
// counted twice.
const bothKinds: WrongFile = (() => {
  const session = 'session-both-kinds'; const account = 'account-both-kinds'; const cwd = '/synthetic/project-both-kinds';
  return {
    name: 'both kinds for each response', version: '0.166.0', wrongFrom: 5,
    lines: [
      sessionMeta(0, { session, cwd, account, version: '0.166.0' }),
      turnContext(1, 'gpt-5', cwd),
      usageRecord(2, 'response-b1', usageA, session),
      tokenCount(3, { total: totalA, last: usageA, limits: [limit(30, FIVE_HOURS, RESET)] }),
      usageRecord(4, 'response-b2', lastB, session),
      tokenCount(5, { total: totalB, last: lastB, limits: [limit(32, FIVE_HOURS, RESET)] }),
      usageRecord(6, 'response-b3', lastC, session),
      tokenCount(7, { total: totalC, last: lastC, limits: [limit(34, FIVE_HOURS, RESET)] }),
    ],
    right: [{ line: 2, id: responseId('response-b1'), tokens: usageA, session, account, cwd, model: 'gpt-5' },
      { line: 4, id: responseId('response-b2'), tokens: lastB, session, account, cwd, model: 'gpt-5' }],
    wrong: [{ line: 5, id: totalId('unknown', totalB), tokens: lastB, session: 'unknown' },
      { line: 6, id: responseId('response-b3'), tokens: lastC, session: 'unknown' }],
    readings: [{ line: 3, window: limit(30, FIVE_HOURS, RESET), account, model: 'gpt-5' },
      { line: 5, window: limit(32, FIVE_HOURS, RESET) }, { line: 7, window: limit(34, FIVE_HOURS, RESET) }],
    counted: [600, 250, 60],
  };
})();

// Two session_meta lines: the wrong record stands before the second, so it belongs to the first session.
const twoSessions: WrongFile = (() => {
  const first = 'session-first'; const second = 'session-second'; const cwd = '/synthetic/project-first'; const later = '/synthetic/project-second';
  return {
    name: 'two session_meta lines', version: '0.166.0', wrongFrom: 3, versions: { 4: '0.166.0', 5: '0.166.0', 6: '0.166.0' },
    lines: [
      sessionMeta(0, { session: first, cwd, account: 'account-first', version: '0.166.0' }),
      turnContext(1, 'gpt-5', cwd),
      usageRecord(2, 'response-m1', usageA),
      usageRecord(3, 'response-m2', lastB),
      sessionMeta(4, { session: second, cwd: later, account: 'account-second', forkedFrom: first, version: '0.166.0' }),
      turnContext(5, 'gpt-6-sol', later),
      usageRecord(6, 'response-m3', lastC),
    ],
    right: [{ line: 2, id: responseId('response-m1'), tokens: usageA, session: first, account: 'account-first', cwd, model: 'gpt-5' },
      { line: 6, id: responseId('response-m3'), tokens: lastC, session: second, parent: first, account: 'account-second', cwd: later, model: 'gpt-6-sol' }],
    wrong: [{ line: 3, id: responseId('response-m2'), tokens: lastB, session: 'unknown' }],
    readings: [],
    counted: [600, 250, 60],
  };
})();

// A session of an older Codex that names no account: its records are placed, with the account still empty.
const withoutAccount: WrongFile = (() => {
  const session = 'session-no-account'; const cwd = '/synthetic/project-no-account';
  return {
    name: 'running totals without an account', version: '0.152.0', wrongFrom: 3,
    lines: [
      sessionMeta(0, { session, cwd, version: '0.152.0' }),
      turnContext(1, 'gpt-5', cwd),
      tokenCount(2, { total: totalA, last: usageA }),
      tokenCount(3, { total: totalB, last: lastB }),
    ],
    right: [{ line: 2, id: totalId(session, totalA), tokens: usageA, session, cwd, model: 'gpt-5' }],
    wrong: [{ line: 3, id: totalId('unknown', totalB), tokens: lastB, session: 'unknown' }],
    readings: [],
    counted: [500, 150, 45],
  };
})();

// A running total logged twice with the cut between: the wrong record is the second line, which is no record at all.
const repeatedTotal: WrongFile = (() => {
  const session = 'session-repeated'; const account = 'account-repeated'; const cwd = '/synthetic/project-repeated';
  return {
    name: 'a running total logged twice', version: '0.152.0', wrongFrom: 3,
    lines: [
      sessionMeta(0, { session, cwd, account, version: '0.152.0' }),
      turnContext(1, 'gpt-5', cwd),
      tokenCount(2, { total: totalA, last: usageA }),
      tokenCount(3, { total: totalA, last: usageA }),
      tokenCount(4, { total: totalB, last: lastB }),
    ],
    right: [{ line: 2, id: totalId(session, totalA), tokens: usageA, session, account, cwd, model: 'gpt-5' }],
    wrong: [{ line: 3, id: totalId('unknown', totalA), tokens: usageA, session: 'unknown' },
      { line: 4, id: totalId('unknown', totalB), tokens: lastB, session: 'unknown' }],
    readings: [],
    counted: [500, 150, 45],
  };
})();

// The fast tier is in Codex's log database alone, by session, so a record without its session lost it.
const databaseTier: WrongFile = (() => {
  const session = 'session-database-tier'; const account = 'account-database-tier'; const cwd = '/synthetic/project-database-tier';
  return {
    name: 'a fast tier from the log database', version: '0.166.0', wrongFrom: 3, prioritySession: session,
    lines: [
      sessionMeta(0, { session, cwd, account, version: '0.166.0' }),
      turnContext(1, 'gpt-5', cwd),
      usageRecord(2, 'response-d1', usageA),
      usageRecord(3, 'response-d2', lastB),
    ],
    right: [{ line: 2, id: responseId('response-d1'), tokens: usageA, session, account, cwd, model: 'gpt-5', tier: 'fast' }],
    wrong: [{ line: 3, id: responseId('response-d2'), tokens: lastB, session: 'unknown' }],
    readings: [],
    counted: [500, 150, 45],
  };
})();

export const wrongFiles = { perResponse, runningTotals, totalsWithoutLast, totalsWithoutCacheWrite, bothKinds, twoSessions,
  withoutAccount, repeatedTotal, databaseTier } satisfies Record<string, WrongFile>;
