import { makeQuotaObservation, ALL_MODELS_SCOPE } from '../../quota/index.js';
import { hashValue, type QuotaObservation, type Store, type StoreRecord } from '../../store/index.js';
import { applyCodexStateLine, asObject, codexRecord, newCodexFileState, takeRunningTotal, UNKNOWN_SESSION, usageFigures,
  type CodexFileState, type CodexStateLine, type JsonObject } from './schema.js';

// An earlier build read the later part of a grown file without the state its earlier lines give, and stored those rows with
// the session "unknown". This puts them right from the stored raw events, which outlive the log file. A row is removed only
// where the right row for its usage is written or already stored; a row that cannot be proved stays as it is.

type Tiers = ReadonlyMap<string, StoreRecord['tier']>;
type WrongRow = Pick<StoreRecord, 'id' | 'at' | 'sourceFile' | 'sourceOffset'>;
interface StoredEvent { sourceOffset: number; eventKind: string; becameRecord: number; envelope: string }

// The rows a scan could not put right, by file: a digest of those rows and of how far the file was read. While neither
// changes, no later scan reads the file's raw events again. A row an older build adds, or a new line, changes it.
const LEFT_KEY = 'codexRowsLeft';
const TOTAL_ID = `codex:delta:${UNKNOWN_SESSION}:`;

const field = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

function parseEnvelope(text: string): JsonObject | undefined {
  try { return asObject(JSON.parse(text)); } catch { return undefined; }
}

const envelopeStateLine = (kind: string, envelope: JsonObject): CodexStateLine => ({
  kind, sessionId: field(envelope.sessionId), parentSessionId: (field(envelope.parentSessionId) ?? field(envelope.forkedFromId)) || null,
  projectKey: field(envelope.projectKey) ?? null, accountId: field(envelope.accountHash) ?? null, model: field(envelope.model),
  serviceTier: envelope.serviceTier,
});

// A usage line of the file with what the reader knows there.
interface UsageLine { offset: number; envelope: JsonObject; usage: JsonObject; state: CodexFileState; becameRecord: boolean }

interface TotalPlace { row: WrongRow; line: UsageLine; repeats: boolean }

interface FileWalk {
  records: Array<{ row: WrongRow; line: UsageLine }>;
  totals: TotalPlace[];
  // Lines that made a record under an id another line's wrong row now has.
  shared: UsageLine[];
  first: { line: UsageLine; pairOffset: number | undefined } | undefined;
  perResponse: Map<string, UsageLine[]>;
}

const iso = (value: unknown): string | undefined => {
  const at = field(value);
  return at === undefined || Number.isNaN(Date.parse(at)) ? undefined : new Date(at).toISOString();
};

// The session in force at the line; with none, the one the line itself names.
function sessionOf(line: UsageLine): string | undefined {
  if (line.state.sessionId !== UNKNOWN_SESSION) return line.state.sessionId;
  const own = field(line.envelope.sessionId);
  return own && own !== UNKNOWN_SESSION ? own : undefined;
}

function rightRecord(line: UsageLine, sourceFile: string, machineId: string, databaseTiers: Tiers, ownTier: StoreRecord['tier'], hash?: string): StoreRecord | undefined {
  const sessionId = sessionOf(line);
  if (sessionId === undefined) return undefined;
  const { state, envelope } = line;
  const named = state.tier === 'standard' ? databaseTiers.get(sessionId) : state.tier;
  const event = { timestamp: envelope.timestamp, payload: { response_id: envelope.responseId, model: envelope.model } };
  return codexRecord(line.usage, event, { machineId, sourceFile, sourceOffset: line.offset, sessionId, parentSessionId: state.parentSessionId,
    projectKey: state.projectKey, accountId: state.accountId, model: state.model, tier: named ?? ownTier }, hash);
}

type ReadingCheck = (envelope: JsonObject, state: CodexFileState) => void;

function walkFile(store: Store, sourceFile: string, wrong: ReadonlyMap<number, WrongRow>, wrongIds: ReadonlySet<string>, databaseTiers: Tiers, onLimits: ReadingCheck): FileWalk {
  const walk: FileWalk = { records: [], totals: [], shared: [], first: undefined, perResponse: new Map() };
  const state = newCodexFileState();
  let origin: UsageLine | undefined;
  for (const event of store.database.iterate<StoredEvent>(`SELECT sourceOffset, eventKind, becameRecord, envelope FROM rawEvents
    WHERE vendor = 'codex' AND sourceFile = ? AND eventKind IN ('session_meta', 'turn_context', 'event_msg/thread_settings_applied',
      'event_msg/token_count', 'token_usage_record') ORDER BY sourceOffset`, [sourceFile])) {
    const envelope = parseEnvelope(event.envelope);
    if (!envelope) continue;
    applyCodexStateLine(state, envelopeStateLine(event.eventKind, envelope), databaseTiers);
    // The time must be the line's own: a file written again from its start can leave another line's raw event here.
    const found = wrong.get(event.sourceOffset);
    const row = found && found.at === iso(envelope.timestamp) ? found : undefined;
    const lineOf = (usage: JsonObject): UsageLine => ({ offset: event.sourceOffset, envelope, usage, state: { ...state },
      becameRecord: event.becameRecord === 1 });
    if (event.eventKind === 'token_usage_record') {
      const line = lineOf(asObject(envelope.usage) ?? {});
      const figures = usageFigures(line.usage);
      if (!walk.first) {
        const pair = state.turnTotal;
        walk.first = { line, pairOffset: pair?.last && usageFigures(pair.last) === figures ? pair.offset : undefined };
      }
      const same = walk.perResponse.get(figures);
      if (same) same.push(line); else walk.perResponse.set(figures, [line]);
      if (row) walk.records.push({ row, line });
    }
    const total = event.eventKind === 'event_msg/token_count' ? asObject(envelope.totalUsage) : undefined;
    if (total) {
      const usage = takeRunningTotal(state, total, asObject(envelope.lastUsage), event.sourceOffset);
      const line = lineOf(usage ?? {});
      if (usage) origin = line;
      if (usage && !row && line.becameRecord && wrongIds.has(TOTAL_ID + hashValue(JSON.stringify(total)))) walk.shared.push(line);
      if (row && origin) walk.totals.push({ row, line: usage ? line : { ...origin, envelope: { ...origin.envelope, lastUsage: envelope.lastUsage } }, repeats: !usage });
    }
    if (event.eventKind === 'event_msg/token_count') onLimits(envelope, state);
  }
  return walk;
}

// The id a per-response line's right row has.
function perResponseId(line: UsageLine): string | undefined {
  const response = field(line.envelope.responseId);
  if (response) return `codex:response:${response}`;
  const session = sessionOf(line);
  return session === undefined ? undefined : `codex:delta:${session}:${hashValue(JSON.stringify(line.envelope.usage))}`;
}

function repairFile(store: Store, sourceFile: string, rows: WrongRow[], wrongIds: ReadonlySet<string>, databaseTiers: Tiers,
  onLimits: ReadingCheck): { done: Map<string, string>; restored: string[] } {
  // The wrong row's id, and the id of the row that now counts its usage.
  const done = new Map<string, string>();
  const wrong = new Map(rows.map((row) => [row.sourceOffset, row]));
  const walk = walkFile(store, sourceFile, wrong, wrongIds, databaseTiers, onLimits);
  const stored = (id: string): StoreRecord | undefined => store.database.get<StoreRecord>('SELECT * FROM records WHERE id = ?', [id]);
  const isRight = (id: string | undefined): boolean => {
    const row = id === undefined ? undefined : stored(id);
    return row !== undefined && row.sessionId !== UNKNOWN_SESSION;
  };
  const rowAt = (line: UsageLine): string | undefined => {
    const session = sessionOf(line);
    return session === undefined ? undefined : store.database.get<{ id: string }>(`SELECT id FROM records WHERE sessionId = ? AND vendor = 'codex'
      AND machineId = ? AND sourceFile = ? AND sourceOffset = ?`, [session, store.machineId, sourceFile, line.offset])?.id;
  };
  const put = (row: WrongRow, line: UsageLine, hash?: string): void => {
    const old = stored(row.id);
    const right = old && rightRecord(line, sourceFile, store.machineId, databaseTiers, old.tier, hash);
    // A per-response row keeps its id: another id says the raw event is not the row's own.
    if (!old || !right || (right.id !== row.id && hash === undefined)) return;
    store.removeRecord(row.id);
    store.upsertRecord(line.offset === row.sourceOffset ? { ...right, localDay: old.localDay } : right);
    done.set(row.id, right.id);
  };
  const drop = (row: WrongRow, counted: string): void => { store.removeRecord(row.id); done.set(row.id, counted); };

  for (const { row, line } of walk.records) {
    if (field(line.envelope.responseId)) put(row, line);
    else if (row.id.startsWith(TOTAL_ID)) put(row, line, row.id.slice(TOTAL_ID.length));
  }
  const first = walk.first;
  const firstId = first && perResponseId(first.line);
  const pairOffset = first && isRight(firstId) ? first.pairOffset : undefined;
  for (const { row, line, repeats } of walk.totals) {
    if (!row.id.startsWith(TOTAL_ID)) continue;
    const hash = row.id.slice(TOTAL_ID.length);
    if (first && row.sourceOffset > first.line.offset) {
      // The file counts by response here, so this usage is already on a per-response line.
      const last = asObject(line.envelope.lastUsage);
      const counted = last && (walk.perResponse.get(usageFigures(last)) ?? []).map(perResponseId).find(isRight);
      if (counted) drop(row, counted);
    } else if (firstId && line.offset === pairOffset) {
      drop(row, firstId);
      store.markNotRecord({ vendor: 'codex', sourceFile, sourceOffset: row.sourceOffset });
    } else if (repeats) {
      const session = sessionOf(line);
      const sameId = session === undefined ? undefined : `codex:delta:${session}:${hash}`;
      const earlier = isRight(sameId) ? sameId : rowAt(line);
      if (earlier) drop(row, earlier);
      // Both lines were read without a session and share one id, so the second line's zero took the first one's place.
      else if (line.becameRecord && JSON.stringify(line.envelope.totalUsage) === repeatedTotal(store, row)) put(row, line, hash);
    } else put(row, line, hash);
  }
  // The first response's running total can be a right row while its per-response record was the wrong one.
  if (first && pairOffset !== undefined && [...done.values()].includes(firstId as string)) {
    const id = rowAt({ ...first.line, offset: pairOffset, state: { ...first.line.state } });
    if (id) { store.removeRecord(id); store.markNotRecord({ vendor: 'codex', sourceFile, sourceOffset: pairOffset }); }
  }
  // Two lines with equal totals, read without a session, made one id, and the later row took the earlier one's place.
  const restored: string[] = [];
  for (const line of walk.shared) {
    if ((first && line.offset > first.line.offset) || line.offset === pairOffset) continue;
    const right = rightRecord(line, sourceFile, store.machineId, databaseTiers, 'standard', hashValue(JSON.stringify(line.envelope.totalUsage)));
    if (!right || isRight(right.id) || rowAt(line)) continue;
    store.upsertRecord(right);
    restored.push(right.id);
  }
  return { done, restored };
}

function repeatedTotal(store: Store, row: WrongRow): string | undefined {
  const event = store.database.get<{ envelope: string }>("SELECT envelope FROM rawEvents WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset = ?",
    [row.sourceFile, row.sourceOffset]);
  const total = event && parseEnvelope(event.envelope)?.totalUsage;
  return total ? JSON.stringify(total) : undefined;
}

// ------------------------------------------------------------------------------------------------------ quota readings

const resetOf = (value: unknown): string | null => typeof value === 'number' && value > 0 ? new Date(value * 1_000).toISOString() : null;

function limitsMatch(envelope: JsonObject, reading: QuotaObservation): boolean {
  const limits = asObject(envelope.rateLimits);
  return [limits?.primary, limits?.secondary].some((value) => {
    const window = asObject(value);
    return window !== undefined && window.window_minutes === reading.windowMinutes && window.used_percent === reading.usedPercent
      && resetOf(window.resets_at) === reading.resetsAt;
  });
}

const byTime = (readings: Iterable<QuotaObservation>): Map<string, QuotaObservation[]> => {
  const map = new Map<string, QuotaObservation[]>();
  for (const reading of readings) map.set(reading.observedAt, [...map.get(reading.observedAt) ?? [], reading]);
  return map;
};

// The readings that a line of a file naming no account could have written: those are that file's own.
function readingsOfOtherFiles(store: Store, readings: QuotaObservation[]): Set<string> {
  const wanted = byTime(readings);
  const named = new Set<string>();
  const found = new Map<string, Set<string>>();
  for (const event of store.database.iterate<{ sourceFile: string; eventKind: string; envelope: string }>(`SELECT sourceFile, eventKind, envelope
    FROM rawEvents WHERE vendor = 'codex' AND eventKind IN ('session_meta', 'event_msg/token_count')`)) {
    const envelope = parseEnvelope(event.envelope);
    if (!envelope) continue;
    if (event.eventKind === 'session_meta') { if (field(envelope.accountHash)) named.add(event.sourceFile); continue; }
    for (const reading of wanted.get(iso(envelope.timestamp) ?? '') ?? []) {
      if (limitsMatch(envelope, reading)) found.set(event.sourceFile, (found.get(event.sourceFile) ?? new Set()).add(reading.quotaObservationId));
    }
  }
  return new Set([...found].filter(([sourceFile]) => !named.has(sourceFile)).flatMap(([, ids]) => [...ids]));
}

// --------------------------------------------------------------------------------------------------------- the one entry

// Returns the id of the row that now counts each wrong row put right.
export function repairCodexRows(store: Store, databaseTiers: Tiers): string[] {
  const wrongRows = (): Map<string, WrongRow[]> => {
    const files = new Map<string, WrongRow[]>();
    for (const row of store.database.all<WrongRow>(`SELECT id, at, sourceFile, sourceOffset FROM records
      WHERE sessionId = ? AND vendor = 'codex' AND machineId = ? ORDER BY id`, [UNKNOWN_SESSION, store.machineId])) {
      const rows = files.get(row.sourceFile);
      if (rows) rows.push(row); else files.set(row.sourceFile, [row]);
    }
    return files;
  };
  const digest = (sourceFile: string, rows: WrongRow[]): string =>
    hashValue([store.getCursor(sourceFile)?.byteOffset ?? '', ...rows.map((row) => `${row.id}@${row.sourceOffset}`)].join('\n'));
  const mark = store.database.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [LEFT_KEY])?.value;
  const before = parseEnvelope(mark ?? '') ?? {};
  const left: Record<string, string> = {};
  const done: string[] = [];

  let withoutAccount: Map<string, QuotaObservation[]> | undefined;
  const placed = new Map<string, { wrong: QuotaObservation; right: QuotaObservation[] }>();
  const files = wrongRows();
  const wrongIds = new Set([...files.values()].flat().map((row) => row.id));
  for (const [sourceFile, rows] of files) {
    const now = digest(sourceFile, rows);
    if (before[sourceFile] === now) { left[sourceFile] = now; continue; }
    const readings = withoutAccount ??= byTime(store.database.all<QuotaObservation>(`SELECT * FROM quotaObservations
      WHERE vendor = 'codex' AND machineId = ? AND accountId IS NULL AND source = 'rollout'`, [store.machineId]));
    const { done: repaired, restored } = repairFile(store, sourceFile, rows, wrongIds, databaseTiers, (envelope, state) => {
      const accountId = state.accountId;
      if (!accountId || readings.size === 0) return;
      for (const wrong of readings.get(iso(envelope.timestamp) ?? '') ?? []) {
        if ((wrong.scope !== ALL_MODELS_SCOPE && wrong.scope !== state.model) || !limitsMatch(envelope, wrong)) continue;
        const { quotaObservationId, ...fields } = wrong;
        const place = placed.get(quotaObservationId) ?? { wrong, right: [] };
        place.right.push(makeQuotaObservation({ ...fields, accountId, scope: state.model ?? ALL_MODELS_SCOPE }));
        placed.set(quotaObservationId, place);
      }
    });
    done.push(...repaired.values(), ...restored);
    const rest = rows.filter((row) => !repaired.has(row.id));
    if (rest.length > 0) left[sourceFile] = digest(sourceFile, rest);
  }
  if (placed.size > 0) {
    const shared = readingsOfOtherFiles(store, [...placed.values()].map(({ wrong }) => wrong));
    for (const [id, { right }] of placed) {
      for (const reading of right) store.insertQuotaObservation(reading);
      if (!shared.has(id)) store.removeQuotaObservation(id);
    }
  }
  const next = Object.keys(left).length > 0 ? JSON.stringify(left) : undefined;
  if (next === undefined && mark !== undefined) store.database.run('DELETE FROM meta WHERE key = ?', [LEFT_KEY]);
  else if (next !== undefined && next !== mark) store.database.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [LEFT_KEY, next]);
  return done;
}
