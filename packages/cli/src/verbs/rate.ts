import { buildRate, type RateDocument, type RateOptions } from '../../../engine/src/rate/index.js';
import { coverageLine } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';

export async function rateResult(storeOverride: string | undefined, options: RateOptions, warning?: (value: string) => void): Promise<RateDocument> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let result: RateDocument;
  try { result = buildRate(store, options); } finally { await store.close(); }
  try {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.putReceipt({ id: result.receiptId, inputsHash: result.receiptId.slice(2), body: JSON.stringify({
      schema: 'aiplanaudit.receipt.v1', kind: 'rate', id: result.receiptId, options }), createdAt: result.generatedAt }); }
    finally { await writable.close(); }
  } catch (error) { warning?.(`receipt ${result.receiptId} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return result;
}

const noRateYetLine = 'no rate for the selected week';

export function formatRateTable(result: RateDocument): string {
  const lines = ['Vendor  Window  Week      Model       Tokens/%  API micro-USD/%  State'];
  for (const row of result.weeks) lines.push(`${row.series.vendor.padEnd(7)} ${row.series.windowLabel.padEnd(7)} ${row.week.padEnd(9)} ${(row.model ?? 'all').padEnd(11)} ${String(row.tokensPerPercent?.total ?? '-').padStart(8)} ${String(row.apiEquivalentPerPercent?.microUnits ?? '-').padStart(15)}  ${row.resetPairs ? 'reset' : row.noRisePairs ? 'no rise' : 'usable'}`);
  for (const summary of result.summaries.filter((row) => row.model === null)) lines.push(`${summary.series.vendor} ${summary.series.windowLabel}: median ${summary.median?.tokensPerPercent.total ?? 'not enough data'}, trend ${summary.trendPercent === null ? (summary.median && !summary.current?.tokensPerPercent ? noRateYetLine : 'not enough data') : `${summary.trendPercent >= 0 ? '+' : ''}${summary.trendPercent.toFixed(1)}%`}`);
  lines.push(result.coverage.pairingNote, coverageLine(result.coverage), `receipt ${result.receiptId}`);
  return lines.join('\n');
}

export const formatRateNdjson = (result: RateDocument): string => result.weeks.map((row) => JSON.stringify(row)).join('\n');
export const formatRateCsv = (result: RateDocument): string => ['vendor,windowLabel,week,model,tokensPerPercent,apiMicroUnitsPerPercent,resetPairs,noRisePairs',
  ...result.weeks.map((row) => [row.series.vendor, row.series.windowLabel, row.week, row.model ?? '', row.tokensPerPercent?.total ?? '',
    row.apiEquivalentPerPercent?.microUnits ?? '', row.resetPairs, row.noRisePairs].join(','))].join('\r\n');
