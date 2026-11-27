import { buildPricesDocument, type PriceListRow, type PricesDocument, type UnitPrices } from '../../../engine/src/prices/index.js';
import { reportRecordQuery } from '../../../engine/src/report.js';
import { openStore, storeExists } from '../../../engine/src/store/index.js';

export interface PricesOptions {
  since?: string;
  until?: string;
  vendor?: string;
  account?: string;
  machine?: string;
  model?: string;
}

export async function pricesResult(storeOverride: string | undefined, options: PricesOptions): Promise<PricesDocument> {
  if (!(await storeExists(storeOverride))) return buildPricesDocument([]);
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  try { return buildPricesDocument(store.queryRecords(reportRecordQuery(options))); }
  finally { await store.close(); }
}

const rate = (value: number | null | undefined): string => value === null || value === undefined ? '-' : `$${(value / 1_000_000).toFixed(6)}`;
const condition = (row: PriceListRow): string => row.condition
  ? Object.entries(row.condition).map(([name, value]) => `${name}=${value}`).join(',') : '-';

function rowCells(row: PriceListRow): string[] {
  return [row.model, row.tier, condition(row), row.priced ? 'yes' : 'no', row.priced ? '-' : String(row.recordCount),
    rate(row.unitPrices?.input), rate(row.unitPrices?.output), rate(row.unitPrices?.cacheRead),
    rate(row.unitPrices?.cacheWrite5m), rate(row.unitPrices?.cacheWrite1h), row.retrievedAt ?? '-', row.sourceUrl ?? '-'];
}

export function formatPricesTable(document: PricesDocument): string {
  const header = ['Model', 'Tier', 'Condition', 'Priced', 'Records', 'Input', 'Output', 'Cache read', 'Write 5m', 'Write 1h', 'Retrieved', 'Source'];
  const rows = document.rows.map(rowCells);
  const widths = header.map((value, index) => Math.max(value.length, ...rows.map((row) => row[index]?.length ?? 0)));
  const line = (cells: string[]): string => cells.map((cell, index) => index < 5 ? cell.padEnd(widths[index] ?? 0) : cell.padStart(widths[index] ?? 0)).join('  ');
  const check = document.check ? [
    ...document.check.sources.map((source) => `${source.name}: ${source.status}, ${source.rowsCompared} rows compared, ${source.notInSource} not in source${source.detail ? ` (${source.detail})` : ''}`),
    ...document.check.differences.map((item) => `${item.source}: ${item.model} ${item.tier} ${item.field} snapshot ${rate(item.snapshot)} external ${rate(item.external)}`),
  ] : [];
  return [line(header), ...rows.map(line), ...check, `prices ${document.snapshotDate} snapshot ${document.snapshotId}`].join('\n');
}

const csvCell = (value: string | number | boolean | null): string => {
  const text = value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export function formatPricesCsv(document: PricesDocument): string {
  const header = ['model', 'tier', 'condition', 'priced', 'recordCount', 'input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'retrievedAt', 'sourceUrl'];
  const rows = document.rows.map((row) => {
    const units: UnitPrices | null = row.unitPrices;
    return [row.model, row.tier, row.condition ? JSON.stringify(row.condition) : '', row.priced, row.priced ? '' : row.recordCount, units?.input ?? '', units?.output ?? '',
      units?.cacheRead ?? '', units?.cacheWrite5m ?? '', units?.cacheWrite1h ?? '', row.retrievedAt, row.sourceUrl];
  });
  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

export function formatPricesNdjson(document: PricesDocument): string {
  return document.rows.map((row) => JSON.stringify(row)).join('\n');
}
