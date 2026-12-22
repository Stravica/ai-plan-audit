import { hashValue, localDay, normalizeProjectPath, type StoreRecord } from '../../store/index.js';

export const CODEX_READER_VERSION = 'codex-2';
// The session of a record whose file, as far as it was read, names none.
export const UNKNOWN_SESSION = 'unknown';
export type JsonObject = Record<string, unknown>;
export const asObject = (value: unknown): JsonObject | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;

export function codexKind(event: unknown): string {
  const value = asObject(event);
  const type = text(value?.type) ?? 'unknown';
  const payloadType = text(asObject(value?.payload)?.type);
  return payloadType ? `${type}/${payloadType}` : type;
}

export const knownCodexKind = (kind: string): boolean => new Set([
  'session_meta', 'turn_context', 'token_usage_record', 'compacted', 'world_state',
  'event_msg/token_count', 'event_msg/thread_settings_applied', 'event_msg/item_completed',
  'event_msg/task_started', 'event_msg/task_complete', 'event_msg/turn_aborted',
  'response_item/reasoning', 'response_item/message', 'response_item/custom_tool_call',
  'response_item/custom_tool_call_output', 'response_item/function_call', 'response_item/function_call_output',
  'response_item/additional_tools',
]).has(kind);

const pickUsage = (usage: JsonObject | undefined): JsonObject | undefined => usage ? {
  input_tokens: count(usage.input_tokens), cached_input_tokens: count(usage.cached_input_tokens),
  cache_write_input_tokens: count(usage.cache_write_input_tokens), output_tokens: count(usage.output_tokens),
  reasoning_output_tokens: count(usage.reasoning_output_tokens), total_tokens: count(usage.total_tokens),
} : undefined;

export function projectCodexEnvelope(event: unknown, parseError = false): JsonObject {
  if (parseError) return { parseError: true, type: 'unknown' };
  const value = asObject(event) ?? {};
  const payload = asObject(value.payload) ?? {};
  const info = asObject(payload.info);
  const settings = asObject(payload.thread_settings);
  const rates = asObject(payload.rate_limits);
  const rateBlock = (block: unknown): JsonObject | null => {
    const item = asObject(block);
    return item ? { used_percent: count(item.used_percent), window_minutes: count(item.window_minutes), resets_at: count(item.resets_at) } : null;
  };
  return {
    type: text(value.type) ?? 'unknown', payloadType: text(payload.type) ?? null, timestamp: text(value.timestamp) ?? null,
    ordinal: count(value.ordinal), sessionId: text(payload.session_id) ?? text(payload.id) ?? null,
    threadId: text(payload.thread_id) ?? null, turnId: text(payload.turn_id) ?? null,
    rootTurnId: text(payload.root_turn_id) ?? null, responseId: text(payload.response_id) ?? null,
    cliVersion: text(payload.cli_version) ?? null, originator: text(payload.originator) ?? null,
    source: text(payload.source) ?? null, parentSessionId: text(payload.parent_session_id) ?? text(payload.parentSessionId) ?? null,
    forkedFromId: text(payload.forked_from_id) ?? null, model: text(payload.model) ?? text(settings?.model) ?? null,
    serviceTier: text(payload.service_tier) ?? text(settings?.service_tier) ?? null,
    accountHash: text(payload.creator_account_id) ? hashValue(text(payload.creator_account_id) as string) : null,
    projectKey: text(payload.cwd) ? hashValue(normalizeProjectPath(text(payload.cwd) as string)) : null,
    usage: pickUsage(asObject(payload.usage)), totalUsage: pickUsage(asObject(info?.total_token_usage)),
    lastUsage: pickUsage(asObject(info?.last_token_usage)),
    rateLimits: rates ? { primary: rateBlock(rates.primary), secondary: rateBlock(rates.secondary) } : null,
  };
}

export interface CodexRecordContext {
  machineId: string; sourceFile: string; sourceOffset: number; sessionId: string; parentSessionId: string | null;
  projectKey: string | null; accountId: string | null; model: string | null; tier: StoreRecord['tier'];
}

// Per-response usage is keyed by response_id. Older token_count-only files use a session plus cumulative-total
// signature. Repeated totals, compaction copies, resume copies and archive moves therefore insert once.
export function codexRecord(usage: JsonObject, event: unknown, context: CodexRecordContext, fallbackKey?: string): StoreRecord | undefined {
  const value = asObject(event) ?? {};
  const payload = asObject(value.payload) ?? {};
  const responseId = text(payload.response_id);
  const at = text(value.timestamp);
  if (!at || Number.isNaN(Date.parse(at))) return undefined;
  const input = count(usage.input_tokens);
  const cached = Math.min(input, count(usage.cached_input_tokens));
  const output = count(usage.output_tokens);
  return {
    id: responseId ? `codex:response:${responseId}` : `codex:delta:${context.sessionId}:${fallbackKey ?? hashValue(JSON.stringify(pickUsage(usage)))}`,
    vendor: 'codex', machineId: context.machineId, accountId: context.accountId, sessionId: context.sessionId,
    parentSessionId: context.parentSessionId, projectKey: context.projectKey, model: text(payload.model) ?? context.model,
    tier: context.tier, inputTokens: input - cached, outputTokens: output, cacheReadTokens: cached,
    cacheWrite5mTokens: count(usage.cache_write_input_tokens), cacheWrite1hTokens: 0,
    reasoningTokens: Math.min(output, count(usage.reasoning_output_tokens)), at: new Date(at).toISOString(), localDay: localDay(at),
    readerVersion: CODEX_READER_VERSION, sourceFile: context.sourceFile, sourceOffset: context.sourceOffset,
  };
}

export const mapTier = (value: unknown): StoreRecord['tier'] => value === 'priority' ? 'fast'
  : ['standard', 'fast', 'batch', 'long-context'].includes(String(value)) ? value as StoreRecord['tier'] : 'standard';

const usageKeys = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'] as const;

// The five figures of a usage block as one text, so two blocks can be compared.
export const usageFigures = (usage: JsonObject): string => usageKeys.map((key) => count(usage[key])).join('/');

// What one line says of the lines after it: the same few fields, read from a log line or from its stored envelope.
export interface CodexStateLine {
  kind: string;
  sessionId?: string | undefined;
  parentSessionId?: string | null;
  projectKey?: string | null;
  accountId?: string | null;
  model?: string | undefined;
  serviceTier?: unknown;
}

// The last running total before a file's first per-response record, while no new turn has begun after it. The two can be
// one response logged on two lines.
export interface RunningTotalLine { total: JsonObject; last: JsonObject | undefined; offset: number; sessionId: string }

// What a Codex reader knows at a line of a file, from the lines before it.
export interface CodexFileState {
  sessionId: string; parentSessionId: string | null; projectKey: string | null; accountId: string | null;
  model: string | null; tier: StoreRecord['tier']; hasPerResponse: boolean;
  previousTotal: Record<string, number> | undefined; turnTotal: RunningTotalLine | undefined;
}

export const newCodexFileState = (): CodexFileState => ({ sessionId: UNKNOWN_SESSION, parentSessionId: null, projectKey: null,
  accountId: null, model: null, tier: 'standard', hasPerResponse: false, previousTotal: undefined, turnTotal: undefined });

export function codexStateLine(event: unknown, kind: string): CodexStateLine {
  const payload = asObject(asObject(event)?.payload) ?? {};
  const projectKey = typeof payload.cwd === 'string'
    ? hashValue(payload.cwd.replaceAll('\\', '/').replace(/^\/mnt\/([a-zA-Z])\//, '$1:/').toLowerCase()) : null;
  if (kind === 'session_meta') {
    const sessionId = payload.session_id ?? payload.id;
    return { kind, ...(sessionId === undefined || sessionId === null ? {} : { sessionId: String(sessionId) }),
      parentSessionId: String(payload.parent_session_id ?? payload.forked_from_id ?? '') || null, projectKey,
      accountId: typeof payload.creator_account_id === 'string' ? hashValue(payload.creator_account_id) : null };
  }
  if (kind === 'turn_context') return { kind, model: text(payload.model), projectKey };
  if (kind === 'event_msg/thread_settings_applied') {
    const settings = asObject(payload.thread_settings);
    return { kind, model: text(settings?.model), serviceTier: settings?.service_tier };
  }
  return { kind };
}

export function applyCodexStateLine(state: CodexFileState, line: CodexStateLine, databaseTiers: ReadonlyMap<string, StoreRecord['tier']>): void {
  if (line.kind === 'session_meta') {
    state.sessionId = line.sessionId ?? state.sessionId; state.parentSessionId = line.parentSessionId ?? null;
    state.projectKey = line.projectKey ?? null; state.accountId = line.accountId ?? null;
  }
  if (line.kind === 'turn_context') {
    state.model = line.model ?? state.model; state.projectKey = line.projectKey ?? state.projectKey; state.turnTotal = undefined;
  }
  if (line.kind === 'event_msg/thread_settings_applied') { state.model = line.model ?? state.model; state.tier = mapTier(line.serviceTier); }
  if (databaseTiers.has(state.sessionId) && state.tier === 'standard') state.tier = databaseTiers.get(state.sessionId) ?? state.tier;
}

// The usage a running total adds to the one before it, or undefined where its five figures are the same: the line repeats
// that total and is no record.
export function takeRunningTotal(state: CodexFileState, total: JsonObject, last: JsonObject | undefined, offset: number): JsonObject | undefined {
  const previous = state.previousTotal;
  const current = Object.fromEntries(usageKeys.map((key) => [key, Number(total[key] ?? 0)]));
  if (previous && usageKeys.every((key) => current[key] === previous[key])) {
    if (state.turnTotal) state.turnTotal = { ...state.turnTotal, last };
    return undefined;
  }
  state.previousTotal = current;
  state.turnTotal = { total, last, offset, sessionId: state.sessionId };
  if (!previous) return last ?? total;
  return Object.fromEntries(usageKeys.map((key) => {
    const now = current[key] ?? 0; const before = previous[key] ?? 0;
    return [key, now >= before ? now - before : now];
  }));
}

export const codexVersion = (event: unknown): string => text(asObject(asObject(event)?.payload)?.cli_version) ?? 'unknown';
