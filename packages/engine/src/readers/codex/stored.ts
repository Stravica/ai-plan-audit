import type { Store, StoreRecord } from '../../store/index.js';
import { applyCodexStateLine, asObject, codexRecord, iso, newCodexFileState, projectCodexEnvelope, takeResponse, takeRunningTotal, UNKNOWN_SESSION, usageFigures, usageTokens,
  type CodexFileState, type CodexStateLine, type CodexTiers, type JsonObject, type LineContext, type RunningTotalLine } from './schema.js';

// What the stored raw events of a Codex file say, read by the rules the file itself is read by. The raw events outlive the
// log file, and they hold its figures but not the running total's own text, so they prove a row's figures and not every id.

export { iso };

export const field = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

export function parseEnvelope(text: string): JsonObject | undefined {
  try { return asObject(JSON.parse(text)); } catch { return undefined; }
}

export const envelopeStateLine = (kind: string, envelope: JsonObject): CodexStateLine => ({
  kind, sessionId: field(envelope.sessionId), parentSessionId: (field(envelope.parentSessionId) ?? field(envelope.forkedFromId)) || null,
  projectKey: field(envelope.projectKey) ?? null, accountId: field(envelope.accountHash) ?? null, model: field(envelope.model),
  serviceTier: envelope.serviceTier, at: iso(envelope.timestamp), forked: Boolean(field(envelope.forkedFromId)),
});

// The session in force at the line; with none, the one the line itself names.
export function sessionOf(line: { envelope: JsonObject; state: Pick<CodexFileState, 'sessionId'> }): string | undefined {
  if (line.state.sessionId !== UNKNOWN_SESSION) return line.state.sessionId;
  const own = field(line.envelope.sessionId);
  return own && own !== UNKNOWN_SESSION ? own : undefined;
}

export interface StoredLine { sourceOffset: number; eventKind: string; becameRecord: number; envelope: string }

const SESSION = 'session_meta';
const USAGE = 'token_usage_record';
const TOTAL = 'event_msg/token_count';
const PAGE_LINES = 256;
// The lines that usage is read from: those that hold it, and those that say what holds for the lines after them.
const SPEAKING: readonly string[] = [SESSION, 'turn_context', 'event_msg/thread_settings_applied', TOTAL, USAGE];

// The lines of a file that the kinds name, in order and a page at a time: a session can hold tens of thousands, and a row
// can be written between two of them.
function* storedLines(store: Store, sourceFile: string, kinds: readonly string[], until = Number.MAX_SAFE_INTEGER, pageLines = PAGE_LINES): IterableIterator<StoredLine> {
  let after = -1;
  for (;;) {
    const page = store.database.all<StoredLine>(`SELECT sourceOffset, eventKind, becameRecord, envelope FROM rawEvents
      WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset > ? AND sourceOffset <= ? AND eventKind IN (${kinds.map(() => '?').join(', ')})
      ORDER BY sourceOffset LIMIT ${pageLines}`, [sourceFile, after, until, ...kinds]);
    yield* page;
    if (page.length < pageLines) return;
    after = page[page.length - 1]?.sourceOffset ?? after;
  }
}

// The files whose stored events hold an earlier content beside the last one, as a version before this one left them where a
// log was rewritten in place. A read from the start writes every line anew, so an event of the earlier content was written
// before a line that stands ahead of it. Usage lines say nothing here, for a re-parse writes them again, nor do lines that
// could not be parsed, which are written ahead of the others.
export function filesOfTwoContents(store: Store, sourceFile?: string): string[] {
  return store.database.all<{ sourceFile: string }>(`SELECT DISTINCT sourceFile FROM (
    SELECT sourceFile, rowid AS written, LAG(rowid) OVER (PARTITION BY sourceFile ORDER BY sourceOffset) AS ahead FROM rawEvents
    WHERE vendor = 'codex' ${sourceFile === undefined ? '' : 'AND sourceFile = ?'} AND eventKind NOT IN ('unknown', '${TOTAL}', '${USAGE}'))
    WHERE written < ahead`, sourceFile === undefined ? [] : [sourceFile]).map((row) => row.sourceFile);
}

// Whether the lines of a file before a position are the ones the store holds of it. A log that only grew holds each line
// that usage is read from at its place, with all that is stored of it, and no other one; a log that was rewritten in place
// does not, whatever its size and time say, or its usage is the stored one line by line. Take is given each line before the
// position, and same is asked once after them.
export class StoredContent {
  private readonly lines: Iterator<StoredLine>;
  private next: IteratorResult<StoredLine>;
  // How much further on than in the file a line can be stored. A scan adds up the length of each line as decoded, which is
  // another one where the bytes are no valid text, and the next scan starts from the right place again.
  private drifts = [0];
  private equal = true;

  constructor(store: Store, sourceFile: string, private readonly end: number) {
    this.lines = storedLines(store, sourceFile, SPEAKING);
    this.next = this.lines.next();
  }

  // Offset and bytes are the line's own, bytes without its LF. A line that cannot be parsed has no kind.
  take(text: string, offset: number, bytes: number, event?: unknown, kind?: string): void {
    if (!this.equal) return;
    this.equal = offset + bytes < this.end;
    if (kind !== undefined && SPEAKING.includes(kind)) {
      const stored = this.next.done ? undefined : this.next.value;
      const drift = (stored?.sourceOffset ?? 0) - offset;
      this.equal &&= stored?.eventKind === kind && this.drifts.includes(drift) && stored.envelope === JSON.stringify(projectCodexEnvelope(event));
      this.drifts = drift === 0 ? [0] : [0, drift];
      this.next = this.lines.next();
    }
    const more = Buffer.byteLength(text) - bytes;
    if (more !== 0) this.drifts = [0, ...this.drifts.slice(0, 64).map((drift) => drift + more)];
  }

  same(): boolean { return this.equal && this.next.done === true; }
}

// A stored usage line of a file, with what the reader knows there.
export interface StoredUsage {
  line: StoredLine; envelope: JsonObject; state: CodexFileState;
  // Of a response line: its usage, and what it says of the running total before it.
  response?: { usage: JsonObject; replaced?: RunningTotalLine; missed?: RunningTotalLine };
  // Of a line whose running total differs from the one before it: the total, and the figures of the one before.
  total?: { taken: RunningTotalLine; figures: string; previous: string | undefined };
}

export function* storedUsage(store: Store, sourceFile: string, tiers: CodexTiers = new Map()): IterableIterator<StoredUsage> {
  const state = newCodexFileState();
  for (const line of storedLines(store, sourceFile, SPEAKING)) {
    const envelope = parseEnvelope(line.envelope);
    if (!envelope) continue;
    applyCodexStateLine(state, envelopeStateLine(line.eventKind, envelope), tiers);
    if (line.eventKind === USAGE) {
      const usage = asObject(envelope.usage) ?? {};
      yield { line, envelope, state, response: { usage, ...takeResponse(state, usage, envelope.timestamp) } };
    } else if (line.eventKind === TOTAL) {
      const total = asObject(envelope.totalUsage);
      const previous = state.previousTotal && usageFigures(state.previousTotal);
      const taken = total && takeRunningTotal(state, total, asObject(envelope.lastUsage), line.sourceOffset, envelope.timestamp);
      yield { line, envelope, state, ...(taken ? { total: { taken, figures: usageFigures(total), previous } } : {}) };
    } else yield { line, envelope, state };
  }
}

// The state that the session lines of a file give, by all of them or by the first alone.
export function sessionLinesOf(store: Store, sourceFile: string, first = false): CodexFileState {
  const state = newCodexFileState();
  for (const line of storedLines(store, sourceFile, [SESSION], Number.MAX_SAFE_INTEGER, first ? 1 : PAGE_LINES)) {
    const envelope = parseEnvelope(line.envelope);
    if (!envelope) continue;
    applyCodexStateLine(state, envelopeStateLine(SESSION, envelope), new Map());
    if (first) break;
  }
  return state;
}

// ---------------------------------------------------------------------------------------------------- Rows for a re-parse

export interface StoredRecords {
  // By line, the record of each line of the file that has none yet.
  records: Map<number, StoreRecord>;
  // The running total that the file's first stored response takes the place of.
  replaced: RunningTotalLine | undefined;
}

export function recordsOfStoredFile(store: Store, sourceFile: string): StoredRecords {
  let first: RunningTotalLine | undefined;
  const records = new Map<number, StoreRecord>();
  // Which of its lines are the log's is not known: a scan that finds the file reads it again.
  if (filesOfTwoContents(store, sourceFile).length > 0) return { records, replaced: undefined };
  const put = (offset: number, usage: JsonObject, envelope: JsonObject, context: LineContext, key?: string): void => {
    const sessionId = sessionOf({ envelope, state: context });
    const record = sessionId === undefined ? undefined
      : codexRecord(usage, { timestamp: envelope.timestamp, payload: { response_id: envelope.responseId, model: envelope.model } },
        { ...context, machineId: store.machineId, sourceFile, sourceOffset: offset, sessionId }, key);
    if (record) records.set(offset, record);
  };
  for (const { line, envelope, state, response, total } of storedUsage(store, sourceFile)) {
    if (response) {
      const { usage, replaced, missed } = response;
      if (replaced) { records.delete(replaced.offset); first = replaced; }
      if (missed) put(missed.offset, missed.usage, { timestamp: missed.timestamp }, missed.context, missed.key);
      if (asObject(envelope.usage) && line.becameRecord === 0) put(line.sourceOffset, usage, envelope, state);
    }
    if (total?.taken.row && line.becameRecord === 0) put(line.sourceOffset, total.taken.usage, envelope, state, total.taken.key);
  }
  return { records, replaced: first };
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
    const taken = total && takeRunningTotal(state, total, asObject(envelope?.lastUsage), line.sourceOffset, envelope?.timestamp);
    if (taken) found.set(line.sourceOffset, taken.usage);
  }
  return found;
}

// ------------------------------------------------------------------------------------------ Files whose rows an id was lost in

// The files an earlier build lost rows of, which only the file itself can give back: running totals that can be rows and
// have none, beside a response line, and in a store that no scan has looked at for them (mended says one has), a total that
// came back after another one, or a total logged twice in a row whose row holds no tokens.
export function filesWithLostRows(store: Store, mended: boolean): string[] {
  const empty = new Set(mended ? [] : store.database.all<{ place: string }>(`SELECT sourceFile || ':' || sourceOffset AS place FROM records
    WHERE vendor = 'codex' AND machineId = ? AND inputTokens = 0 AND outputTokens = 0 AND cacheReadTokens = 0 AND cacheWrite5mTokens = 0`,
  [store.machineId]).map((row) => row.place));
  return store.database.all<{ sourceFile: string }>("SELECT DISTINCT sourceFile FROM rawEvents WHERE vendor = 'codex' ORDER BY sourceFile")
    .map((row) => row.sourceFile).filter((sourceFile) => lostRows(store, sourceFile, mended, empty));
}

function lostRows(store: Store, sourceFile: string, mended: boolean, empty: ReadonlySet<string>): boolean {
  const seen = new Set<string>();
  const without = new Set<number>();
  let responses = false;
  for (const { line, response, total, state } of storedUsage(store, sourceFile)) {
    if (response) {
      responses = true;
      if (response.replaced) without.delete(response.replaced.offset);
      if (response.missed && iso(response.missed.timestamp) !== undefined) without.add(response.missed.offset);
    }
    if (line.eventKind !== TOTAL) continue;
    if (!total) {
      if (!mended && !state.hasPerResponse && line.becameRecord === 1 && empty.has(`${sourceFile}:${line.sourceOffset}`)) return true;
      continue;
    }
    if (!total.taken.row) continue;
    if (!mended && seen.has(total.figures)) return true;
    seen.add(total.figures);
    if (line.becameRecord === 0 && iso(total.taken.timestamp) !== undefined) without.add(line.sourceOffset);
  }
  return responses && without.size > 0;
}
