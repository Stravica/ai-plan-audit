import { hashValue } from '../../store/index.js';

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'usedTokens', 'maxTokens'] as const;
const SAFE_PREFIX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[[A-Za-z]{1,32}\] $/;
const CLIENT_VERSION = /^\d+(?:\.\d+)+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const MAX_TOKEN_LENGTH = 32;
const MAX_TEXT_LENGTH = 128;
const MAX_CLIENT_VERSION_LENGTH = 32;

type JsonObject = Record<string, unknown>;

export interface CursorRawLine {
  line: string;
  relativeFileHash: string;
  lineHash?: string;
}

const asObject = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;

export function safeCursorClientVersion(value: unknown): string {
  if (typeof value === 'string' && value.length <= MAX_CLIENT_VERSION_LENGTH && CLIENT_VERSION.test(value)) return value;
  return 'unknown';
}

export function sanitizeCursorRawEventEnvelope(envelope: string): string {
  try {
    const parsed = asObject(JSON.parse(envelope));
    const metadata = asObject(parsed?.metadata);
    if (!parsed || !metadata || !('client_version' in metadata)) return envelope;
    const clientVersion = safeCursorClientVersion(metadata.client_version);
    if (clientVersion === metadata.client_version) return envelope;
    return JSON.stringify({ ...parsed, metadata: { ...metadata, client_version: clientVersion } });
  } catch {
    return envelope;
  }
}

function safeMetadata(value: unknown): JsonObject {
  const input = asObject(value);
  const output: JsonObject = {};
  if (!input) return output;
  for (const field of TOKEN_FIELDS) {
    const candidate = input[field];
    if (typeof candidate === 'string' && candidate.length <= MAX_TOKEN_LENGTH && /^\d+$/.test(candidate)) {
      output[field] = candidate;
    }
  }
  const modelName = input.modelName;
  if (typeof modelName === 'string' && modelName.length > 0 && modelName.length <= MAX_TEXT_LENGTH) output.modelName = modelName;
  if ('client_version' in input) output.client_version = safeCursorClientVersion(input.client_version);
  return output;
}

export function cursorRawEventEnvelope(line: string, relativeFile: string): JsonObject {
  const jsonStart = line.indexOf('{');
  let metadata: JsonObject = {};
  if (jsonStart >= 0) {
    try { metadata = safeMetadata(asObject(JSON.parse(line.slice(jsonStart)))?.metadata); }
    catch { /* A malformed line has no safely recoverable metadata. */ }
  }
  const prefix = jsonStart >= 0 ? line.slice(0, jsonStart) : '';
  return {
    prefix: SAFE_PREFIX.test(prefix) ? prefix : '',
    metadata,
    relativeFileHash: hashValue(relativeFile),
    lineHash: hashValue(line),
  };
}

export function cursorRawLineFromEnvelope(value: JsonObject): CursorRawLine | undefined {
  if (typeof value.line === 'string' && typeof value.relativeFile === 'string') {
    return { line: value.line, relativeFileHash: hashValue(value.relativeFile) };
  }
  if (typeof value.prefix !== 'string' || !SAFE_PREFIX.test(value.prefix)
    || typeof value.relativeFileHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.relativeFileHash)) return undefined;
  return {
    line: `${value.prefix}${JSON.stringify({ metadata: safeMetadata(value.metadata) })}`,
    relativeFileHash: value.relativeFileHash,
    ...(typeof value.lineHash === 'string' && /^[a-f0-9]{64}$/.test(value.lineHash) ? { lineHash: value.lineHash } : {}),
  };
}
