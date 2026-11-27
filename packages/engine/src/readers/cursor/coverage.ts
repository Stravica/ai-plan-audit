import type { CursorBilledUsageSpan, Store } from '../../store/index.js';

export interface CursorCoverageSummary {
  conversations: number;
  earliestConversationDate: string | null;
  earliestLogDate: string | null;
  recordsSeenForJoin: number;
}

export interface CursorCoverageInput extends CursorCoverageSummary {
  hasLogRecords: boolean;
  machineIds?: string[];
  billedUsage?: { first: string; last: string };
  billedUsageSpans?: CursorBilledUsageSpan[];
}

const importedSpans = (input: CursorCoverageInput): CursorBilledUsageSpan[] =>
  input.billedUsageSpans ?? (input.billedUsage ? [input.billedUsage] : []);

const emptySummary = (): CursorCoverageSummary => ({
  conversations: 0,
  earliestConversationDate: null,
  earliestLogDate: null,
  recordsSeenForJoin: 0,
});

export function readCursorCoverageSummary(store: Store): CursorCoverageSummary {
  const database = (store as Store & { database?: Store['database'] }).database;
  if (!database) return emptySummary();
  const value = database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'cursorCoverageSummary'")?.value;
  if (!value) return emptySummary();
  try {
    const parsed = JSON.parse(value) as Partial<CursorCoverageSummary>;
    return {
      conversations: typeof parsed.conversations === 'number' && parsed.conversations > 0 ? parsed.conversations : 0,
      earliestConversationDate: typeof parsed.earliestConversationDate === 'string' ? parsed.earliestConversationDate : null,
      earliestLogDate: typeof parsed.earliestLogDate === 'string' ? parsed.earliestLogDate : null,
      recordsSeenForJoin: typeof parsed.recordsSeenForJoin === 'number' && parsed.recordsSeenForJoin > 0
        ? parsed.recordsSeenForJoin : 0,
    };
  } catch {
    return emptySummary();
  }
}

export const hasCursorLogRecords = (store: Store): boolean =>
  store.database.get<{ found: number }>("SELECT 1 AS found FROM records WHERE vendor = 'cursor' LIMIT 1")?.found === 1;

export function cursorHeldFrom(input: CursorCoverageInput): string | null {
  const dates = [input.earliestConversationDate, input.earliestLogDate,
    ...importedSpans(input).map((span) => span.first.slice(0, 10))]
    .filter((value): value is string => Boolean(value)).sort();
  return dates[0] ?? null;
}

export function coverageMachineScope(machineIds: string[], localMachineId: string): string {
  const localOnly = machineIds.length === 1 && machineIds[0] === localMachineId;
  return localOnly ? 'on this machine'
    : `across ${machineIds.length} machine${machineIds.length === 1 ? '' : 's'}`;
}

export const CURSOR_BEST_EFFORT_SENTENCE = 'Cursor token counts come from its local log and are not billed figures';

export const CURSOR_CACHE_WRITE_DURATION_SENTENCE = '* Cursor does not provide a duration for cache writes';

export function cursorCoverageSentences(input: CursorCoverageInput, heldScope = 'on this machine'): string[] {
  const spans = importedSpans(input);
  const present = input.conversations > 0 || input.hasLogRecords || spans.length > 0;
  if (!present) return [];
  const heldFrom = cursorHeldFrom(input);
  const sentences: string[] = [];
  if (heldFrom) sentences.push(`Cursor data held from ${heldFrom} ${heldScope}`);
  if (input.hasLogRecords) {
    if (spans.length > 1) {
      sentences.push('Unfiltered reports use Cursor log counts outside imported spans. These are not billed figures');
    } else {
      sentences.push(spans.length === 1
        ? 'Unfiltered reports use Cursor log counts outside the imported span. These are not billed figures'
        : CURSOR_BEST_EFFORT_SENTENCE);
    }
  }
  if (input.earliestLogDate && input.earliestConversationDate && input.earliestLogDate > input.earliestConversationDate) {
    sentences.push(`Cursor local logs start at ${input.earliestLogDate}. Earlier conversations are held`);
  }
  if (input.conversations > 0 && !input.hasLogRecords && spans.length === 0) {
    sentences.push('Cursor: sessions and models only, no token counts');
  }
  for (const span of spans) {
    sentences.push(`Cursor billed figures from the usage file, ${span.first} to ${span.last}`);
  }
  return sentences;
}
