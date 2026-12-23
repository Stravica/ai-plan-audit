// Rows, prices and costs for the tests of the numbered issues. No price stands here: each comes from the shipped
// snapshot's own row, found by model, tier and prompt size, so a test says how a figure is made and never what it is.
import { priceSnapshot } from './prices/index.js';
import { hashValue, localDay, type StoreRecord } from './store/index.js';

export const MADE_UP_MODEL = 'made-up-model';

// 10:00 to 10:59 UTC is one and the same day in every zone CI runs the suite in.
export const atMinute = (day: string, minute: number): string => `${day}T10:${String(minute).padStart(2, '0')}:00.000Z`;

let offset = 0;
export const usageRow = (fields: Partial<StoreRecord> & Pick<StoreRecord, 'id' | 'vendor' | 'at'>): StoreRecord => ({
  machineId: 'machine-synthetic', accountId: null, sessionId: `session-${fields.id}`, parentSessionId: null, projectKey: null, model: 'gpt-5',
  tier: 'standard', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
  localDay: localDay(fields.at), readerVersion: `${fields.vendor}-2`, sourceFile: hashValue('/synthetic/issues'), sourceOffset: (offset += 1), ...fields,
});

export interface SnapshotRow {
  model: string; tier: string; condition: { promptTokensAtMost?: number; promptTokensOver?: number } | null;
  unitPrices: Record<'input' | 'output' | 'cacheRead' | 'cacheWrite5m' | 'cacheWrite1h', number | null> & { cacheWrite30m?: number | null };
}
export const snapshotRows = priceSnapshot.rows as unknown as SnapshotRow[];

// The row of a model and tier that a prompt of this size takes.
export const snapshotRow = (model: string, tier: string, prompt = 1): SnapshotRow | undefined => snapshotRows.find((row) =>
  row.model === model && row.tier === tier && (row.condition?.promptTokensAtMost === undefined || prompt <= row.condition.promptTokensAtMost)
  && (row.condition?.promptTokensOver === undefined || prompt > row.condition.promptTokensOver));

export interface Parts { input?: number; output?: number; cacheRead?: number; cacheWrite5m?: number; cacheWrite1h?: number; cacheWrite30m?: number }

// Micro-USD at the row's own prices, rounded once; null where the row, or a price that is needed, is missing.
export function costOf(row: SnapshotRow | undefined, parts: Parts): number | null {
  if (!row) return null;
  let sum = 0n;
  for (const [name, tokens] of Object.entries(parts) as Array<[keyof Parts, number]>) {
    const price = row.unitPrices[name];
    if (tokens > 0 && (price === null || price === undefined)) return null;
    sum += BigInt(tokens) * BigInt(price ?? 0);
  }
  return Number((sum + 500_000n) / 1_000_000n);
}
