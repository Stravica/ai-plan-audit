import { buildDrift, type DriftDocument } from '../../../engine/src/drift/index.js';
import type { RateOptions } from '../../../engine/src/rate/index.js';
import { coverageLine } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';

export async function driftResult(storeOverride: string | undefined, options: RateOptions, warning?: (value: string) => void): Promise<DriftDocument> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let result: DriftDocument;
  try { result = buildDrift(store, options); } finally { await store.close(); }
  try {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.putReceipt({ id: result.receiptId, inputsHash: result.receiptId.slice(2), body: JSON.stringify({
      schema: 'aiplanaudit.receipt.v1', kind: 'drift', id: result.receiptId, options }), createdAt: result.generatedAt }); }
    finally { await writable.close(); }
  } catch (error) { warning?.(`receipt ${result.receiptId} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return result;
}

export function formatDriftTable(result: DriftDocument): string {
  const lines = result.rows.filter((row) => row.flagged).map((row) => `ALERT ${row.series.vendor} ${row.series.windowLabel}: ${row.trendPercent?.toFixed(1)}% (${row.cause})`);
  if (lines.length === 0) lines.push(...result.rows.map((row) => `${row.series.vendor} ${row.series.windowLabel}: ${row.status === 'ok' ? 'no drift' : 'not enough data'}; chat share ${row.chatShare}`));
  lines.push(coverageLine(result.coverage), `receipt ${result.receiptId}`);
  return lines.join('\n');
}

export const formatDriftNdjson = (result: DriftDocument): string => result.rows.map((row) => JSON.stringify(row)).join('\n');
export const formatDriftCsv = (result: DriftDocument): string => ['vendor,windowLabel,currentWeek,trendPercent,flagged,cause,chatShare',
  ...result.rows.map((row) => [row.series.vendor, row.series.windowLabel, row.currentWeek, row.trendPercent ?? '', row.flagged, row.cause, row.chatShare].join(','))].join('\r\n');
