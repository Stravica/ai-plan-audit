import { hashValue, type StoreRecord } from '../../store/index.js';
import { safeCursorClientVersion } from './raw.js';

export const CURSOR_READER_VERSION = 'cursor-1';
export const CURSOR_UNKNOWN_KIND = 'cursor-token-line';
type JsonObject = Record<string, unknown>;

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'usedTokens', 'maxTokens'] as const;
const REQUIRED_TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;
const PREFIX = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3}) \[[A-Za-z]+\] /;

const asObject = (value: unknown): JsonObject | undefined => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as JsonObject : undefined;

const numericString = (value: unknown): number | undefined => {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

function sameLocal(date: Date, parts: number[]): boolean {
  const [year, month, day, hour, minute, second, millisecond] = parts;
  if ([year, month, day, hour, minute, second, millisecond].some((part) => part === undefined)) return false;
  return date.getFullYear() === year && date.getMonth() === (month as number) - 1 && date.getDate() === day
    && date.getHours() === hour && date.getMinutes() === minute && date.getSeconds() === second
    && date.getMilliseconds() === millisecond;
}

export function cursorLocalTime(prefix: string): { at: string; localDay: string; ambiguous: boolean } | undefined {
  const match = PREFIX.exec(prefix);
  if (!match) return undefined;
  const parts = match.slice(1).map(Number);
  if (parts.length !== 7 || parts.some((part) => !Number.isFinite(part))) return undefined;
  const initial = new Date(parts[0] as number, (parts[1] as number) - 1, parts[2], parts[3], parts[4], parts[5], parts[6]);
  if (!sameLocal(initial, parts)) return undefined;
  const candidates = new Set<number>([initial.getTime()]);
  for (let minutes = -180; minutes <= 180; minutes += 15) {
    if (minutes === 0) continue;
    const candidate = new Date(initial.getTime() + minutes * 60_000);
    if (sameLocal(candidate, parts)) candidates.add(candidate.getTime());
  }
  const earliest = Math.min(...candidates);
  return { at: new Date(earliest).toISOString(), localDay: match[0].slice(0, 10), ambiguous: candidates.size > 1 };
}

export const cursorLineDate = (line: string): string | undefined => PREFIX.exec(line)?.[0].slice(0, 10);

export interface CursorLineContext {
  machineId: string;
  relativeFile: string;
  sourceFile: string;
  sourceOffset: number;
}

export type CursorLineResult =
  | { kind: 'ignore'; version?: string }
  | { kind: 'unknown'; version: string }
  | { kind: 'record'; version: string; ambiguous: boolean; record: StoreRecord };

export function parseCursorLine(line: string, context: CursorLineContext): CursorLineResult {
  const prefix = PREFIX.exec(line);
  if (!prefix) return { kind: 'ignore' };
  const jsonStart = prefix[0].length;
  let value: JsonObject | undefined;
  try { value = asObject(JSON.parse(line.slice(jsonStart))); }
  catch {
    return TOKEN_FIELDS.some((field) => line.includes(`"${field}"`)) ? { kind: 'unknown', version: 'unknown' } : { kind: 'ignore' };
  }
  const metadata = asObject(value?.metadata);
  if (!metadata) return { kind: 'ignore' };
  const version = safeCursorClientVersion(metadata.client_version);
  if (!TOKEN_FIELDS.some((field) => field in metadata)) return { kind: 'ignore', version };
  const model = typeof metadata.modelName === 'string' && metadata.modelName.length > 0 ? metadata.modelName : undefined;
  const counts = Object.fromEntries(REQUIRED_TOKEN_FIELDS.map((field) => [field, numericString(metadata[field])])) as
    Record<(typeof REQUIRED_TOKEN_FIELDS)[number], number | undefined>;
  const time = cursorLocalTime(prefix[0]);
  if (!model || !time || REQUIRED_TOKEN_FIELDS.some((field) => counts[field] === undefined)) return { kind: 'unknown', version };
  const input = counts.inputTokens as number;
  const cacheRead = counts.cacheReadTokens as number;
  const record: StoreRecord = {
    id: `cursor:log:${hashValue(context.relativeFile)}:${hashValue(line)}`,
    vendor: 'cursor', machineId: context.machineId, accountId: null, sessionId: null, parentSessionId: null,
    projectKey: null, model, tier: 'standard', inputTokens: Math.max(0, input - cacheRead),
    outputTokens: counts.outputTokens as number, cacheReadTokens: cacheRead,
    cacheWrite5mTokens: counts.cacheWriteTokens as number, cacheWrite1hTokens: 0, reasoningTokens: 0,
    at: time.at, localDay: time.localDay, readerVersion: CURSOR_READER_VERSION,
    sourceFile: context.sourceFile, sourceOffset: context.sourceOffset,
  };
  return { kind: 'record', version, ambiguous: time.ambiguous, record };
}

export const knownCursorKind = (kind: string): boolean => kind === 'usage';
