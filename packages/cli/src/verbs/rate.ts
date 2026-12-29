import { buildRate, type RateDocument, type RateOptions, type RateSummary } from '../../../engine/src/rate/index.js';
import { coverageLine } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';
import { receiptLine } from './quota.js';

export async function rateResult(storeOverride: string | undefined, options: RateOptions, warning?: (value: string) => void,
  noReceipt = false): Promise<RateDocument> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let result: RateDocument;
  try { result = buildRate(store, options); } finally { await store.close(); }
  const { receiptId } = result;
  if (noReceipt || receiptId === null) return { ...result, receiptId: null };
  try {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.putReceipt({ id: receiptId, inputsHash: receiptId.slice(2), body: JSON.stringify({
      schema: 'aiplanaudit.receipt.v1', kind: 'rate', id: receiptId, options, summaries: result.summaries }), createdAt: result.generatedAt }); }
    finally { await writable.close(); }
  } catch (error) { warning?.(`receipt ${receiptId} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return result;
}

const noRateYetLine = 'no rate for the selected week';

// The lines over all models. With --model the summaries hold that model alone, and its line names it.
export const rateSummaryLines = (summaries: RateSummary[]): string[] => summaries
  .filter((row) => row.model === null || !summaries.some((other) => other.model === null)).map((summary) =>
    `${summary.series.vendor} ${summary.series.windowLabel}${summary.model === null ? '' : ` ${summary.model}`}: median ${summary.median?.tokensPerPercent.total ?? 'not enough data'}, trend ${summary.trendPercent === null ? (summary.median && !summary.current?.tokensPerPercent ? noRateYetLine : 'not enough data') : `${summary.trendPercent >= 0 ? '+' : ''}${summary.trendPercent.toFixed(1)}%`}`);

export function formatRateTable(result: RateDocument): string {
  const lines = ['Vendor  Window  Week      Model       Tokens/%  API micro-USD/%  State'];
  for (const row of result.weeks) lines.push(`${row.series.vendor.padEnd(7)} ${row.series.windowLabel.padEnd(7)} ${row.week.padEnd(9)} ${(row.model ?? 'all').padEnd(11)} ${String(row.tokensPerPercent?.total ?? '-').padStart(8)} ${String(row.apiEquivalentPerPercent?.microUnits ?? '-').padStart(15)}  ${row.resetPairs ? 'reset' : row.noRisePairs ? 'no rise' : row.noResetPairs && !row.usablePairs ? 'gap' : 'usable'}`);
  lines.push(...rateSummaryLines(result.summaries));
  lines.push(result.coverage.pairingNote, coverageLine(result.coverage), receiptLine(result.receiptId));
  return lines.join('\n');
}

export const formatRateNdjson = (result: RateDocument): string => result.weeks.map((row) => JSON.stringify(row)).join('\n');
export const formatRateCsv = (result: RateDocument): string => ['vendor,windowLabel,week,model,tokensPerPercent,apiMicroUnitsPerPercent,resetPairs,noRisePairs',
  ...result.weeks.map((row) => [row.series.vendor, row.series.windowLabel, row.week, row.model ?? '', row.tokensPerPercent?.total ?? '',
    row.apiEquivalentPerPercent?.microUnits ?? '', row.resetPairs, row.noRisePairs].join(','))].join('\r\n');
