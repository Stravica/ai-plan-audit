import type { Store, StoreRecord } from '../../store/index.js';
import { applyCodexStateLine, asObject, codexRecord, newCodexFileState, sameResponse, takeRunningTotal, UNKNOWN_SESSION, usageFigures, usageTokens,
  type CodexFileState, type CodexStateLine, type JsonObject, type RunningTotalLine } from './schema.js';

// What the stored raw events of a Codex file say, read by the rules the file itself is read by. The raw events outlive the
// log file, and they hold its figures but not the running total's own text, so they prove a row's figures and not every id.

export const field = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

export function parseEnvelope(text: string): JsonObject | undefined {
  try { return asObject(JSON.parse(text)); } catch { return undefined; }
}

export const envelopeStateLine = (kind: string, envelope: JsonObject): CodexStateLine => ({
  kind, sessionId: field(envelope.sessionId), parentSessionId: (field(envelope.parentSessionId) ?? field(envelope.forkedFromId)) || null,
  projectKey: field(envelope.projectKey) ?? null, accountId: field(envelope.accountHash) ?? null, model: field(envelope.model),
  serviceTier: envelope.serviceTier,
});

export const iso = (value: unknown): string | undefined => {
  const at = field(value);
  return at === undefined || Number.isNaN(Date.parse(at)) ? undefined : new Date(at).toISOString();
};

// The session in force at the line; with none, the one the line itself names.
export function sessionOf(line: { envelope: JsonObject; state: CodexFileState }): string | undefined {
  if (line.state.sessionId !== UNKNOWN_SESSION) return line.state.sessionId;
  const own = field(line.envelope.sessionId);
  return own && own !== UNKNOWN_SESSION ? own : undefined;
}

interface StoredLine { sourceOffset: number; eventKind: string; becameRecord: number; envelope: string }

const USAGE = 'token_usage_record';
const TOTAL = 'event_msg/token_count';
const PAGE_LINES = 256;

// The lines of a file that the kinds name, in order and a page at a time: a session can hold tens of thousands, and a row
// can be written between two of them.
function* storedLines(store: Store, sourceFile: string, kinds: readonly string[], until = Number.MAX_SAFE_INTEGER): IterableIterator<StoredLine> {
  let after = -1;
  for (;;) {
    const page = store.database.all<StoredLine>(`SELECT sourceOffset, eventKind, becameRecord, envelope FROM rawEvents
      WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset > ? AND sourceOffset <= ? AND eventKind IN (${kinds.map(() => '?').join(', ')})
      ORDER BY sourceOffset LIMIT ${PAGE_LINES}`, [sourceFile, after, until, ...kinds]);
    yield* page;
    if (page.length < PAGE_LINES) return;
    after = page[page.length - 1]?.sourceOffset ?? after;
  }
}

// ---------------------------------------------------------------------------------------------------- Rows for a re-parse

export interface StoredRecords {
  // By line, the record of each line that has none yet.
  records: Map<number, StoreRecord>;
  // The running total that is the first per-response record's own response, with that record's usage.
  counted: { total: RunningTotalLine; usage: JsonObject } | undefined;
}

export function recordsOfStoredFile(store: Store, sourceFile: string): StoredRecords {
  const state = newCodexFileState();
  const found: StoredRecords = { records: new Map(), counted: undefined };
  for (const line of storedLines(store, sourceFile, ['session_meta', 'turn_context', 'event_msg/thread_settings_applied', TOTAL, USAGE])) {
    const envelope = parseEnvelope(line.envelope);
    if (!envelope) continue;
    applyCodexStateLine(state, envelopeStateLine(line.eventKind, envelope), new Map());
    let usage: JsonObject | undefined;
    let key: string | undefined;
    if (line.eventKind === USAGE) {
      usage = asObject(envelope.usage);
      if (usage && !state.hasPerResponse && state.turnTotal && sameResponse(state.turnTotal, usage)) {
        found.records.delete(state.turnTotal.offset);
        found.counted = { total: state.turnTotal, usage };
      }
      state.hasPerResponse = true;
    }
    if (line.eventKind === TOTAL && !state.hasPerResponse) {
      const total = asObject(envelope.totalUsage);
      const taken = total && takeRunningTotal(state, total, asObject(envelope.lastUsage), line.sourceOffset);
      usage = taken?.usage; key = taken?.key;
    }
    const sessionId = sessionOf({ envelope, state });
    if (!usage || line.becameRecord === 1 || sessionId === undefined) continue;
    const record = codexRecord(usage, { timestamp: envelope.timestamp, payload: { response_id: envelope.responseId, model: envelope.model } }, {
      machineId: store.machineId, sourceFile, sourceOffset: line.sourceOffset, sessionId, parentSessionId: state.parentSessionId,
      projectKey: state.projectKey, accountId: state.accountId, model: state.model, tier: state.tier, tierName: state.tierName }, key);
    if (record) found.records.set(line.sourceOffset, record);
  }
  return found;
}

// ------------------------------------------------------------------------------------- Rows that count cache writes twice

type Figures = Pick<StoreRecord, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWrite5mTokens' | 'reasoningTokens'>;
type WrittenRow = Figures & Pick<StoreRecord, 'id' | 'at' | 'sourceFile' | 'sourceOffset'>;

// An earlier build left tokens written to the cache in ordinary input as well. Each such row is put right where its own
// stored line gives exactly the figures it holds; any other row stays. Returns the ids of the rows changed.
export function mendCacheWrites(store: Store): string[] {
  const rows = store.database.all<WrittenRow>(`SELECT id, at, inputTokens, outputTokens, cacheReadTokens, cacheWrite5mTokens, reasoningTokens, sourceFile, sourceOffset
    FROM records WHERE vendor = 'codex' AND machineId = ? AND cacheWrite5mTokens > 0 ORDER BY sourceFile, sourceOffset, id`, [store.machineId]);
  const done: string[] = [];
  let totalsOf: string | undefined;
  let totals = new Map<number, JsonObject>();
  for (const row of rows) {
    const line = store.database.get<{ eventKind: string; envelope: string }>(
      "SELECT eventKind, envelope FROM rawEvents WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset = ?", [row.sourceFile, row.sourceOffset]);
    const envelope = line && parseEnvelope(line.envelope);
    if (!envelope || iso(envelope.timestamp) !== row.at) continue;
    let usage: JsonObject | undefined;
    if (line.eventKind === USAGE) {
      const response = field(envelope.responseId);
      if (response === undefined || row.id === `codex:response:${response}`) usage = asObject(envelope.usage);
    } else if (line.eventKind === TOTAL) {
      // A running total's row is the difference to the total before it, so the file's totals are walked from the first.
      if (totalsOf !== row.sourceFile) { totalsOf = row.sourceFile; totals = differences(store, row.sourceFile); }
      usage = totals.get(row.sourceOffset);
    }
    if (!usage) continue;
    const right = usageTokens(usage);
    const wrong = { ...right, inputTokens: Math.max(0, Number(usage.input_tokens) - right.cacheReadTokens) };
    if (wrong.inputTokens === right.inputTokens || (Object.keys(wrong) as Array<keyof Figures>).some((name) => wrong[name] !== row[name])) continue;
    store.database.run('UPDATE records SET inputTokens = ? WHERE id = ?', [right.inputTokens, row.id]);
    done.push(row.id);
  }
  return done;
}

function differences(store: Store, sourceFile: string): Map<number, JsonObject> {
  const state = newCodexFileState();
  const found = new Map<number, JsonObject>();
  for (const line of storedLines(store, sourceFile, [TOTAL])) {
    const envelope = parseEnvelope(line.envelope);
    const total = asObject(envelope?.totalUsage);
    const taken = total && takeRunningTotal(state, total, asObject(envelope?.lastUsage), line.sourceOffset);
    if (taken) found.set(line.sourceOffset, taken.usage);
  }
  return found;
}

// ------------------------------------------------------------------------------------------ Files whose rows an id was lost in

// The files an earlier build lost rows of, which only the file itself can give back: running totals before the first
// per-response record that have no row, a total that came back after another one, or a total logged twice in a row whose
// row holds no tokens.
export function filesWithLostRows(store: Store): string[] {
  const empty = new Set(store.database.all<{ place: string }>(`SELECT sourceFile || ':' || sourceOffset AS place FROM records
    WHERE vendor = 'codex' AND machineId = ? AND inputTokens = 0 AND outputTokens = 0 AND cacheReadTokens = 0 AND cacheWrite5mTokens = 0`,
  [store.machineId]).map((row) => row.place));
  return store.database.all<{ sourceFile: string }>("SELECT DISTINCT sourceFile FROM rawEvents WHERE vendor = 'codex' ORDER BY sourceFile")
    .map((row) => row.sourceFile).filter((sourceFile) => lostRows(store, sourceFile, empty));
}

function lostRows(store: Store, sourceFile: string, empty: ReadonlySet<string>): boolean {
  const first = store.database.get<{ at: number | null }>(`SELECT MIN(sourceOffset) AS at FROM rawEvents
    WHERE vendor = 'codex' AND sourceFile = ? AND eventKind = '${USAGE}'`, [sourceFile])?.at ?? undefined;
  const state = newCodexFileState();
  const seen = new Set<string>();
  const without = new Set<number>();
  for (const line of storedLines(store, sourceFile, ['turn_context', TOTAL, USAGE], first)) {
    const envelope = parseEnvelope(line.envelope);
    if (!envelope) continue;
    applyCodexStateLine(state, envelopeStateLine(line.eventKind, envelope), new Map());
    if (line.eventKind === USAGE) {
      const usage = asObject(envelope.usage) ?? {};
      if (state.turnTotal && sameResponse(state.turnTotal, usage)) without.delete(state.turnTotal.offset);
    }
    const total = line.eventKind === TOTAL ? asObject(envelope.totalUsage) : undefined;
    if (!total) continue;
    if (!takeRunningTotal(state, total, asObject(envelope.lastUsage), line.sourceOffset)) {
      if (line.becameRecord === 1 && empty.has(`${sourceFile}:${line.sourceOffset}`)) return true;
      continue;
    }
    const figures = usageFigures(total);
    if (seen.has(figures)) return true;
    seen.add(figures);
    if (line.becameRecord === 0 && iso(envelope.timestamp) !== undefined) without.add(line.sourceOffset);
  }
  return first !== undefined && without.size > 0;
}
