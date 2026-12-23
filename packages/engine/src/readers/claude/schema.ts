import { hashValue, localDay, normalizeProjectPath, type StoreRecord } from '../../store/index.js';

export const CLAUDE_READER_VERSION = 'claude-2';

type JsonObject = Record<string, unknown>;

const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;

export function eventKind(event: unknown): string {
  const value = object(event);
  const type = string(value?.type) ?? 'unknown';
  const subtype = string(value?.subtype);
  return subtype ? `${type}:${subtype}` : type;
}

const knownKinds = new Set([
  'assistant', 'user', 'system', 'attachment', 'file-history-snapshot', 'queue-operation', 'mode',
  'session-owner', 'bridge-session', 'atis-latch', 'last-prompt', 'api-request-shape', 'api-request-blob',
  'api-request', 'ai-title', 'tools-used', 'pr-link', 'file-history-delta', 'cost-state', 'permission-mode',
  'data-flow-records', 'api-request-route', 'call-started', 'derived-from', 'custom-title', 'agent-name', 'launched', 'started', 'result', 'failed',
]);

export function isUnknownKind(kind: string): boolean {
  return !knownKinds.has(kind.split(':')[0] ?? kind);
}

function usageValue(value: unknown, key = ''): unknown {
  if (typeof value === 'number') return value;
  if (value === null && key === 'model') return null;
  if (typeof value === 'string' && ['type', 'model', 'service_tier', 'speed'].includes(key)) return value;
  if (Array.isArray(value)) return value.map((item) => usageValue(item)).filter((item) => item !== undefined);
  const valueObject = object(value);
  if (valueObject) {
    return Object.fromEntries(Object.entries(valueObject)
      .map(([childKey, child]) => [childKey, usageValue(child, childKey)] as const)
      .filter(([, child]) => child !== undefined));
  }
  return undefined;
}

function usageEnvelope(usage: JsonObject | undefined): JsonObject | undefined {
  return usage ? usageValue(usage) as JsonObject : undefined;
}

export function projectEnvelope(event: unknown, parseError = false): JsonObject {
  if (parseError) return { parseError: true };
  const value = object(event) ?? {};
  const message = object(value.message);
  const cwd = string(value.cwd);
  const contentKinds = Array.isArray(message?.content)
    ? message.content.map((item) => ({ type: string(object(item)?.type) ?? 'unknown' }))
    : [];
  return {
    type: string(value.type) ?? 'unknown',
    ...(string(value.subtype) ? { subtype: string(value.subtype) } : {}),
    ...(string(value.uuid) ? { uuid: string(value.uuid) } : {}),
    ...(string(value.parentUuid) ? { parentUuid: string(value.parentUuid) } : {}),
    ...(string(value.sessionId) ? { sessionId: string(value.sessionId) } : {}),
    ...(string(value.parentSessionId) ? { parentSessionId: string(value.parentSessionId) } : {}),
    ...(string(value.requestId) ? { requestId: string(value.requestId) } : {}),
    ...(string(value.timestamp) ? { timestamp: string(value.timestamp) } : {}),
    ...(string(value.version) ? { version: string(value.version) } : {}),
    ...(cwd ? { projectKey: hashValue(normalizeProjectPath(cwd)) } : {}),
    isSidechain: value.isSidechain === true,
    message: message ? {
      ...(string(message.id) ? { id: string(message.id) } : {}),
      ...(string(message.role) ? { role: string(message.role) } : {}),
      ...(string(message.model) ? { model: string(message.model) } : {}),
      content: contentKinds,
      ...(usageEnvelope(object(message.usage)) ? { usage: usageEnvelope(object(message.usage)) } : {}),
    } : undefined,
  };
}

interface RecordContext {
  machineId: string;
  sourceFile: string;
  sourceOffset: number;
  subagentParentSessionId?: string;
  subagentId?: string;
}

// Repeated content lines share message and request ids. Their stable id does not change, and the store's
// recordNewer upsert keeps the last line in a file by source offset. Iterations are distinct by index.
// A null iteration model inherits the assistant message model. fallback_message uses the same token fields.
// Sidechains use parentSessionId when the transcript supplies it; no parent is invented when it does not.
export function recordsFromEvent(event: unknown, context: RecordContext): StoreRecord[] {
  const value = object(event);
  const message = object(value?.message);
  const usage = object(message?.usage);
  if (string(value?.type) !== 'assistant' || string(message?.role) !== 'assistant' || !usage) return [];
  const assistantMessage = message as JsonObject;
  const sessionId = context.subagentId ?? string(value?.sessionId) ?? string(value?.session_id);
  const at = string(value?.timestamp);
  if (!sessionId || !at || Number.isNaN(Date.parse(at))) return [];
  const iterations = Array.isArray(usage.iterations) && usage.iterations.length > 0
    ? usage.iterations.map((entry) => object(entry) ?? {})
    : [usage];
  const messageId = string(assistantMessage.id) ?? string(value?.uuid);
  const requestId = string(value?.requestId);
  const cwd = string(value?.cwd);
  return iterations.map((iteration, index) => {
    const cache = object(iteration.cache_creation) ?? object(usage.cache_creation);
    const details = object(iteration.output_tokens_details) ?? object(usage.output_tokens_details);
    const model = string(iteration.model) ?? string(assistantMessage.model) ?? null;
    const ownId = messageId || requestId
      ? `claude:${messageId ?? ''}:${requestId ?? ''}:${index}`
      : `claude:${sessionId}:${context.sourceOffset}:${index}`;
    // Fast mode stands in speed alone, beside a service_tier of standard.
    const speed = string(iteration.speed) ?? string(usage.speed);
    const tierValue = speed === 'fast' ? 'fast' : string(iteration.service_tier) ?? string(usage.service_tier) ?? speed ?? 'standard';
    const tier = ['standard', 'fast', 'priority', 'batch', 'long-context'].includes(tierValue)
      ? tierValue as StoreRecord['tier'] : 'standard';
    const totalCacheWrite = number(iteration.cache_creation_input_tokens ?? usage.cache_creation_input_tokens);
    const cacheWrite5m = number(cache?.ephemeral_5m_input_tokens);
    const cacheWrite1h = number(cache?.ephemeral_1h_input_tokens);
    return {
      id: ownId,
      vendor: 'claude',
      machineId: context.machineId,
      accountId: null,
      sessionId,
      parentSessionId: string(value?.parentSessionId) ?? context.subagentParentSessionId ?? null,
      projectKey: cwd ? hashValue(normalizeProjectPath(cwd)) : null,
      model,
      tier,
      inputTokens: number(iteration.input_tokens ?? usage.input_tokens),
      outputTokens: number(iteration.output_tokens ?? usage.output_tokens),
      cacheReadTokens: number(iteration.cache_read_input_tokens ?? usage.cache_read_input_tokens),
      cacheWrite5mTokens: cacheWrite5m || (cacheWrite1h === 0 ? totalCacheWrite : 0),
      cacheWrite1hTokens: cacheWrite1h,
      reasoningTokens: number(details?.thinking_tokens),
      at: new Date(at).toISOString(),
      localDay: localDay(at),
      readerVersion: CLAUDE_READER_VERSION,
      sourceFile: context.sourceFile,
      sourceOffset: context.sourceOffset,
    };
  });
}

export function sniffVersion(event: unknown): string {
  return string(object(event)?.version) ?? 'unknown';
}
