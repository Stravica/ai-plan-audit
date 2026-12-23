import { buildDrift, type DriftDocument, type DriftRow } from '../../../engine/src/drift/index.js';
import type { RateOptions } from '../../../engine/src/rate/index.js';
import { coverageLine } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';
import { receiptLine } from './quota.js';

export async function driftResult(storeOverride: string | undefined, options: RateOptions, warning?: (value: string) => void,
  noReceipt = false): Promise<DriftDocument> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let result: DriftDocument;
  try { result = buildDrift(store, options); } finally { await store.close(); }
  const { receiptId } = result;
  if (noReceipt || receiptId === null) return { ...result, receiptId: null };
  try {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.putReceipt({ id: receiptId, inputsHash: receiptId.slice(2), body: JSON.stringify({
      schema: 'aiplanaudit.receipt.v1', kind: 'drift', id: receiptId, options, rows: result.rows }), createdAt: result.generatedAt }); }
    finally { await writable.close(); }
  } catch (error) { warning?.(`receipt ${receiptId} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return result;
}

export function driftRowLines(rows: DriftRow[]): string[] {
  const lines = rows.filter((row) => row.flagged).map((row) => `ALERT ${row.series.vendor} ${row.series.windowLabel}: ${row.trendPercent?.toFixed(1)}% (${row.cause})`);
  if (lines.length === 0) lines.push(...rows.map((row) => `${row.series.vendor} ${row.series.windowLabel}: ${row.status === 'ok' ? 'no drift' : 'not enough data'}; chat share ${row.chatShare}`));
  return lines;
}

export const formatDriftTable = (result: DriftDocument): string =>
  [...driftRowLines(result.rows), coverageLine(result.coverage), receiptLine(result.receiptId)].join('\n');

export const formatDriftNdjson = (result: DriftDocument): string => result.rows.map((row) => JSON.stringify(row)).join('\n');
export const formatDriftCsv = (result: DriftDocument): string => ['vendor,windowLabel,currentWeek,trendPercent,flagged,cause,chatShare',
  ...result.rows.map((row) => [row.series.vendor, row.series.windowLabel, row.currentWeek, row.trendPercent ?? '', row.flagged, row.cause, row.chatShare].join(','))].join('\r\n');
