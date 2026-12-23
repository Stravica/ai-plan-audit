import snapshotData from './snapshots/p-0004.json' with { type: 'json' };
import type { StoreRecord } from '../store/index.js';

export interface UnitPrices {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  cacheWrite30m?: number | null;
  cacheWrite12h?: number | null;
}

export interface PriceRow {
  model: string;
  displayName: string;
  tier: string;
  condition: { promptTokensAtMost?: number; promptTokensOver?: number } | null;
  unitPrices: UnitPrices;
  sourceUrl: string;
  retrievedAt: string;
}

export type PriceListRow = PriceRow & { priced: true } | {
  model: string;
  displayName: string;
  tier: string;
  condition: null;
  unitPrices: null;
  sourceUrl: null;
  retrievedAt: null;
  priced: false;
  recordCount: number;
};

export interface PricesDocument {
  schema: 'aiplanaudit.prices.v1';
  snapshotId: string;
  snapshotDate: string;
  currency: 'USD';
  rows: PriceListRow[];
  check?: PriceCheckDocument;
}

export interface PriceDifference {
  source: 'LiteLLM' | 'models.dev';
  model: string;
  tier: string;
  field: keyof UnitPrices;
  snapshot: number | null;
  external: number;
}

export interface PriceCheckSource {
  name: 'LiteLLM' | 'models.dev';
  url: string;
  status: 'ok' | 'unreachable' | 'shapeNotRecognised';
  rowsCompared: number;
  notInSource: number;
  detail?: string;
}

export interface PriceCheckDocument {
  sources: PriceCheckSource[];
  differences: PriceDifference[];
}

export const priceSnapshot = snapshotData;

function matchesModel(model: string, key: string): boolean {
  return model === key || new RegExp(`^${key.replaceAll('-', '\\-')}-\\d{8}$`).test(model);
}

// The tier a record is priced and listed at: the log's own word where the tier column cannot say it.
export const tierOf = (record: StoreRecord): string => record.tierName ?? record.tier;

export function findPrice(record: StoreRecord): PriceRow | undefined {
  if (record.vendor === 'cursor' && record.cacheWrite5mTokens > 0) return undefined;
  if (!record.model) return undefined;
  const promptTokens = record.inputTokens + record.cacheReadTokens + record.cacheWrite5mTokens + record.cacheWrite1hTokens;
  const tier = tierOf(record);
  return (snapshotData.rows as PriceRow[]).find((row) => {
    if (row.tier !== tier || (record.vendor === 'codex' ? record.model !== row.model : !matchesModel(record.model ?? '', row.model))) return false;
    if (row.condition?.promptTokensAtMost !== undefined && promptTokens > row.condition.promptTokensAtMost) return false;
    if (row.condition?.promptTokensOver !== undefined && promptTokens <= row.condition.promptTokensOver) return false;
    return true;
  });
}

const roundedMillionth = (numerator: bigint): number => Number((numerator + 500_000n) / 1_000_000n);

export function priceRecord(record: StoreRecord): { priced: boolean; microUnits: number | null; missCostMicroUnits: number | null } {
  const row = findPrice(record);
  if (!row) return { priced: false, microUnits: null, missCostMicroUnits: null };
  const components: Array<[number, number | null]> = [
    [record.inputTokens, row.unitPrices.input],
    [record.outputTokens, row.unitPrices.output],
    [record.cacheReadTokens, row.unitPrices.cacheRead],
    // Codex has one kind of cache write, which its price pages give for 30 minutes.
    [record.cacheWrite5mTokens, (record.vendor === 'codex' ? row.unitPrices.cacheWrite30m : row.unitPrices.cacheWrite5m) ?? null],
    [record.cacheWrite1hTokens, row.unitPrices.cacheWrite1h],
  ];
  if (components.some(([tokens, unit]) => tokens > 0 && unit === null)) {
    return { priced: false, microUnits: null, missCostMicroUnits: null };
  }
  const numerator = components.reduce((sum, [tokens, unit]) => sum + BigInt(tokens) * BigInt(unit ?? 0), 0n);
  const missTokens = record.inputTokens + record.cacheWrite5mTokens + record.cacheWrite1hTokens;
  const missCost = row.unitPrices.input === null ? null : roundedMillionth(BigInt(missTokens) * BigInt(row.unitPrices.input));
  return { priced: true, microUnits: roundedMillionth(numerator), missCostMicroUnits: missCost };
}

export function buildPricesDocument(records: StoreRecord[]): PricesDocument {
  const unpriced = new Map<string, { model: string; tier: string; count: number }>();
  for (const record of records) {
    if (priceRecord(record).priced) continue;
    const model = record.model ?? 'unknown';
    const key = `${model}\u0000${tierOf(record)}`;
    const found = unpriced.get(key);
    if (found) found.count += 1;
    else unpriced.set(key, { model, tier: tierOf(record), count: 1 });
  }
  const rows: PriceListRow[] = (snapshotData.rows as PriceRow[]).map((row) => ({ ...row, priced: true }));
  for (const item of [...unpriced.values()].sort((left, right) => left.model.localeCompare(right.model) || left.tier.localeCompare(right.tier))) {
    rows.push({ model: item.model, displayName: item.model, tier: item.tier, condition: null, unitPrices: null,
      sourceUrl: null, retrievedAt: null, priced: false, recordCount: item.count });
  }
  return {
    schema: 'aiplanaudit.prices.v1', snapshotId: snapshotData.snapshotId, snapshotDate: snapshotData.retrievedAt,
    currency: 'USD', rows,
  };
}
