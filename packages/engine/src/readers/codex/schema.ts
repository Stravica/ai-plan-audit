import { hashValue, localDay, normalizeProjectPath, type StoreRecord } from '../../store/index.js';

export const CODEX_READER_VERSION = 'codex-2';
// The session of a record whose file, as far as it was read, names none.
export const UNKNOWN_SESSION = 'unknown';
export type JsonObject = Record<string, unknown>;
export const asObject = (value: unknown): JsonObject | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;

// A line's time as the store holds it, or undefined where the line has none that can be read.
export const iso = (value: unknown): string | undefined => {
  const at = text(value);
  return at === undefined || Number.isNaN(Date.parse(at)) ? undefined : new Date(at).toISOString();
};

export function codexKind(event: unknown): string {
  const value = asObject(event);
  const type = text(value?.type) ?? 'unknown';
  const payloadType = text(asObject(value?.payload)?.type);
  return payloadType ? `${type}/${payloadType}` : type;
}

// Lines without usage whose own type says so, whatever their payload is.
const knownLineTypes = new Set(['dynamic_tools_updated', 'inter_agent_communication', 'inter_agent_communication_metadata',
  'retained_context', 'security_risk_score', 'realtime_item']);

const knownKinds = new Set([
  'session_meta', 'turn_context', 'token_usage_record', 'compacted', 'world_state',
  'event_msg/token_count', 'event_msg/thread_settings_applied', 'event_msg/item_completed',
  'event_msg/task_started', 'event_msg/task_complete', 'event_msg/turn_aborted',
  'response_item/reasoning', 'response_item/message', 'response_item/custom_tool_call',
  'response_item/custom_tool_call_output', 'response_item/function_call', 'response_item/function_call_output',
  'response_item/additional_tools',
  ...['turn_started', 'turn_complete', 'thread_goal_updated', 'thread_rolled_back', 'user_message', 'agent_message', 'agent_reasoning',
    'agent_reasoning_raw_content', 'entered_review_mode', 'exited_review_mode', 'patch_apply_end', 'context_compacted', 'mcp_tool_call_end',
    'web_search_end', 'image_generation_end', 'sub_agent_activity'].map((payload) => `event_msg/${payload}`),
  ...['agent_message', 'local_shell_call', 'tool_search_call', 'tool_search_output', 'web_search_call', 'image_generation_call',
    'configuration_update', 'compaction', 'compaction_summary', 'context_compaction'].map((payload) => `response_item/${payload}`),
]);

export const knownCodexKind = (kind: string): boolean => knownKinds.has(kind) || knownLineTypes.has(kind.split('/')[0] ?? kind);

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
  projectKey: string | null; accountId: string | null; model: string | null; tier: StoreRecord['tier']; tierName?: string | null;
}

// A Codex log counts cached input and tokens written to the cache inside input_tokens; a record counts each token once.
export function usageTokens(usage: JsonObject): Pick<StoreRecord, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWrite5mTokens' | 'reasoningTokens'> {
  const input = count(usage.input_tokens);
  const cached = Math.min(input, count(usage.cached_input_tokens));
  const written = count(usage.cache_write_input_tokens);
  const output = count(usage.output_tokens);
  return { inputTokens: Math.max(0, input - cached - written), outputTokens: output, cacheReadTokens: cached, cacheWrite5mTokens: written,
    reasoningTokens: Math.min(output, count(usage.reasoning_output_tokens)) };
}

// Per-response usage is keyed by response_id. Older token_count-only files use a session plus cumulative-total
// signature. Repeated totals, compaction copies, resume copies and archive moves therefore insert once.
export function codexRecord(usage: JsonObject, event: unknown, context: CodexRecordContext, fallbackKey?: string): StoreRecord | undefined {
  const value = asObject(event) ?? {};
  const payload = asObject(value.payload) ?? {};
  const responseId = text(payload.response_id);
  const at = text(value.timestamp);
  if (!at || Number.isNaN(Date.parse(at))) return undefined;
  return {
    id: responseId ? `codex:response:${responseId}` : `codex:delta:${context.sessionId}:${fallbackKey ?? hashValue(JSON.stringify(pickUsage(usage)))}`,
    vendor: 'codex', machineId: context.machineId, accountId: context.accountId, sessionId: context.sessionId,
    parentSessionId: context.parentSessionId, projectKey: context.projectKey, model: text(payload.model) ?? context.model,
    tier: context.tier, ...usageTokens(usage), cacheWrite1hTokens: 0, at: new Date(at).toISOString(), localDay: localDay(at),
    readerVersion: CODEX_READER_VERSION, sourceFile: context.sourceFile, sourceOffset: context.sourceOffset,
    ...(context.tierName ? { tierName: context.tierName } : {}),
  };
}

// A tier as a record holds it: tierName is the log's own word where tier cannot say it, and tier is standard there.
export interface CodexTier { tier: StoreRecord['tier']; tierName: string | null }
export type CodexTiers = ReadonlyMap<string, CodexTier>;

export function mapTier(value: unknown): CodexTier {
  const word = text(value) ?? '';
  if (word === 'priority') return { tier: 'fast', tierName: null };
  if (word === '' || word === 'default') return { tier: 'standard', tierName: null };
  return ['standard', 'fast', 'batch', 'long-context'].includes(word) ? { tier: word as StoreRecord['tier'], tierName: null }
    : { tier: 'standard', tierName: word };
}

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
  // Of a session line: its time, and whether it names the thread it was forked from.
  at?: string | undefined;
  forked?: boolean;
}

// What a record takes from the lines before its own.
export type LineContext = Pick<CodexFileState, 'sessionId' | 'parentSessionId' | 'projectKey' | 'accountId' | 'model' | 'tier' | 'tierName'>;

export const lineContext = ({ sessionId, parentSessionId, projectKey, accountId, model, tier, tierName }: CodexFileState): LineContext =>
  ({ sessionId, parentSessionId, projectKey, accountId, model, tier, tierName });

// A running total that differs from the one before it. While no new turn has begun, a response record after it can be the
// same response, logged on two lines.
export interface RunningTotalLine {
  last: JsonObject | undefined; offset: number; timestamp: unknown; key: string; context: LineContext;
  // The running total's own five figures.
  figures: string;
  // The usage it adds to the total before it.
  usage: JsonObject;
  // Whether it can be a row: it stands before the file's first stored response, or its own response line has no valid time.
  row: boolean;
  // Whether a response line of its turn, stored or damaged, is known to be its own.
  answered: boolean;
  // Whether that line is damaged: the total is then a row, whatever else has its figures.
  damaged: boolean;
}

// What a Codex reader knows at a line of a file, from the lines before it.
export interface CodexFileState {
  sessionId: string; parentSessionId: string | null; projectKey: string | null; accountId: string | null;
  model: string | null; tier: StoreRecord['tier']; tierName: string | null; hasPerResponse: boolean;
  previousTotal: Record<string, number> | undefined; turnTotal: RunningTotalLine | undefined;
  // How often each running total was counted so far, by its hash.
  totalUses: Map<string, number>;
  // The figures of this turn's response lines whose total has not come yet: the stored ones, and the ones without a valid time.
  responses: string[]; damaged: string[];
  // The sessions that the session lines so far name, how many such lines there are, the first one's time, and whether one
  // names the thread it was forked from.
  sessions: readonly string[]; sessionLines: number; firstSessionAt: string | undefined; forked: boolean;
  // How many running totals can be rows so far, less the one that the first stored response takes the place of.
  rowTotals: number;
}

export const newCodexFileState = (): CodexFileState => ({ sessionId: UNKNOWN_SESSION, parentSessionId: null, projectKey: null,
  accountId: null, model: null, tier: 'standard', tierName: null, hasPerResponse: false, previousTotal: undefined, turnTotal: undefined, totalUses: new Map(),
  responses: [], damaged: [], sessions: [], sessionLines: 0, firstSessionAt: undefined, forked: false, rowTotals: 0 });

export function codexStateLine(event: unknown, kind: string): CodexStateLine {
  const payload = asObject(asObject(event)?.payload) ?? {};
  const projectKey = typeof payload.cwd === 'string'
    ? hashValue(payload.cwd.replaceAll('\\', '/').replace(/^\/mnt\/([a-zA-Z])\//, '$1:/').toLowerCase()) : null;
  if (kind === 'session_meta') {
    const sessionId = payload.session_id ?? payload.id;
    return { kind, at: iso(asObject(event)?.timestamp), forked: Boolean(text(payload.forked_from_id)), ...(sessionId === undefined || sessionId === null ? {} : { sessionId: String(sessionId) }),
      parentSessionId: String(payload.parent_session_id ?? payload.parentSessionId ?? payload.forked_from_id ?? '') || null, projectKey,
      accountId: typeof payload.creator_account_id === 'string' ? hashValue(payload.creator_account_id) : null };
  }
  if (kind === 'turn_context') return { kind, model: text(payload.model), projectKey };
  if (kind === 'event_msg/thread_settings_applied') {
    const settings = asObject(payload.thread_settings);
    return { kind, model: text(settings?.model), serviceTier: settings?.service_tier };
  }
  return { kind };
}

export function applyCodexStateLine(state: CodexFileState, line: CodexStateLine, databaseTiers: CodexTiers): void {
  if (line.kind === 'session_meta') {
    state.sessionId = line.sessionId ?? state.sessionId; state.parentSessionId = line.parentSessionId ?? null;
    state.projectKey = line.projectKey ?? null; state.accountId = line.accountId ?? null;
    if (state.sessionLines === 0) state.firstSessionAt = line.at;
    state.sessionLines += 1; state.forked ||= line.forked ?? false;
    if (line.sessionId !== undefined && !state.sessions.includes(line.sessionId)) state.sessions = [...state.sessions, line.sessionId];
  }
  if (line.kind === 'turn_context') {
    state.model = line.model ?? state.model; state.projectKey = line.projectKey ?? state.projectKey; state.turnTotal = undefined;
    if (state.responses.length > 0) state.responses = [];
    if (state.damaged.length > 0) state.damaged = [];
  }
  if (line.kind === 'event_msg/thread_settings_applied') { state.model = line.model ?? state.model; Object.assign(state, mapTier(line.serviceTier)); }
  // The log database speaks where the file does not: a word the tier column cannot say is the file's own word too.
  if (state.tier === 'standard' && state.tierName === null) Object.assign(state, databaseTiers.get(state.sessionId));
}

const claim = (waiting: string[], figures: string | undefined): boolean => {
  const at = figures === undefined ? -1 : waiting.indexOf(figures);
  if (at >= 0) waiting.splice(at, 1);
  return at >= 0;
};

// The running total of a line, or undefined where its five figures are those of the total before it: the line repeats that total and is no record.
export function takeRunningTotal(state: CodexFileState, total: JsonObject, last: JsonObject | undefined, offset: number, timestamp: unknown): RunningTotalLine | undefined {
  const previous = state.previousTotal;
  const current = Object.fromEntries(usageKeys.map((key) => [key, Number(total[key] ?? 0)]));
  if (previous && usageKeys.every((key) => current[key] === previous[key])) {
    if (state.turnTotal) state.turnTotal.last = last;
    return undefined;
  }
  state.previousTotal = current;
  // A total that comes back after another one is a record of its own: the first keeps the plain hash, the next have :2, :3.
  const hash = hashValue(JSON.stringify(total));
  const uses = (state.totalUses.get(hash) ?? 0) + 1;
  state.totalUses.set(hash, uses);
  const figures = last && usageFigures(last);
  const answered = claim(state.responses, figures);
  const damaged = !answered && claim(state.damaged, figures);
  const line: RunningTotalLine = { last, offset, timestamp, context: lineContext(state), figures: usageFigures(total), key: uses === 1 ? hash : `${hash}:${uses}`,
    row: !state.hasPerResponse || damaged, answered: answered || damaged, damaged,
    usage: previous ? Object.fromEntries(usageKeys.map((name) => {
      const now = current[name] ?? 0; const before = previous[name] ?? 0;
      return [name, now >= before ? now - before : now];
    })) : last ?? total };
  if (line.row) state.rowTotals += 1;
  state.turnTotal = line;
  return line;
}

// What a response line says of the running total before it in the same turn, where that total's last-turn figures are the response's:
// - replaced: the line is the file's first stored response, and the total is no row, for the response is one;
// - missed: the line has no valid time, so it is no response, and a total left out until now is a row.
export function takeResponse(state: CodexFileState, usage: JsonObject, timestamp: unknown): { replaced?: RunningTotalLine; missed?: RunningTotalLine } {
  const figures = usageFigures(usage);
  const total = state.turnTotal;
  const own = total && !total.answered && total.last !== undefined && usageFigures(total.last) === figures ? total : undefined;
  if (own) own.answered = true;
  if (iso(timestamp) === undefined) {
    if (own) own.damaged = true; else state.damaged.push(figures);
    if (!own || own.row) return {};
    own.row = true;
    state.rowTotals += 1;
    return { missed: own };
  }
  const first = !state.hasPerResponse;
  state.hasPerResponse = true;
  if (!own) state.responses.push(figures);
  if (!own || !first) return {};
  state.rowTotals -= 1;
  return { replaced: own };
}

export const codexVersion = (event: unknown): string => text(asObject(asObject(event)?.payload)?.cli_version) ?? 'unknown';
