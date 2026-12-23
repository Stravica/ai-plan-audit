import { coverageLine, CURSOR_CACHE_WRITE_MARKER, foldReportData, reportRowHasCursorCacheWrites, unpricedLine, unpricedUsage,
  type ReportDocument, type ReportOptions, type ReportRow } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';
import { makeReceiptFromFacts, storeReceipt } from '../../../engine/src/receipts/index.js';
import { receiptLine } from './quota.js';

export async function reportResult(storeOverride: string | undefined, options: ReportOptions, warning?: (message: string) => void,
  noReceipt = false): Promise<ReportDocument> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let document: ReportDocument;
  let receipt;
  try {
    const folded = foldReportData(store, options);
    document = folded.document;
    receipt = makeReceiptFromFacts(document, options, folded.receiptFacts);
  }
  finally { await store.close(); }
  document.receiptId = noReceipt ? null : receipt.id;
  if (noReceipt) return document;
  try { await storeReceipt(storeOverride, receipt); } catch (error) { warning?.(`receipt ${receipt.id} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return document;
}

const money = (value: ReportRow['missCost']): string => value ? `$${(value.microUnits / 1_000_000).toFixed(6)}` : '-';
// The + says that the cost leaves out usage without a price.
const cost = (row: ReportRow): string => row.apiEquivalent || !row.pricedPart ? money(row.apiEquivalent) : `${money(row.pricedPart)}+`;

export function formatReportTable(document: ReportDocument, tree = false): string {
  const header = ['Group', 'Input', 'Output', 'Cache read', 'Write 5m', 'Write 1h', 'Idle gaps', 'Cursor billed', 'Miss cost', 'API equivalent'];
  const rows = document.rows.map((row) => [
    tree && row.parentSessionId ? `  ${row.key} (child of ${row.parentSessionId})` : row.key,
    row.inputTokens.toLocaleString('en-US'), row.outputTokens.toLocaleString('en-US'), row.cacheReadTokens.toLocaleString('en-US'),
    `${row.cacheWrite5mTokens.toLocaleString('en-US')}${reportRowHasCursorCacheWrites(row) ? CURSOR_CACHE_WRITE_MARKER : ''}`,
    row.cacheWrite1hTokens.toLocaleString('en-US'), String(row.idleGaps),
    row.cursorBilled?.amount ?? '-', money(row.missCost), cost(row),
  ]);
  const widths = header.map((value, index) => Math.max(value.length, ...rows.map((row) => row[index]?.length ?? 0)));
  const line = (cells: string[]): string => cells.map((cell, index) => index === 0 ? cell.padEnd(widths[index] ?? 0) : cell.padStart(widths[index] ?? 0)).join('  ');
  const treeNote = tree && document.rows.length > 0 && document.rows.every((row) => !row.parentSessionId)
    ? document.coverage.vendors.map((vendor) => `${vendor}: no parent-session field in records`) : [];
  const cursorCacheWriteMarker = document.rows.some(reportRowHasCursorCacheWrites);
  return [line(header), ...rows.map(line), ...unpricedUsage(document.rows).map(unpricedLine), ...treeNote, coverageLine(document.coverage, cursorCacheWriteMarker),
    receiptLine(document.receiptId)].join('\n');
}

const csvCell = (value: string | number | boolean): string => {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export function formatReportCsv(document: ReportDocument): string {
  const rows = document.rows.map((row) => [row.key, row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWrite5mTokens,
    row.cacheWrite1hTokens, row.reasoningTokens, row.idleGaps, row.cursorBilled?.amount ?? '-', row.cursorBilled?.freeRows ?? 0,
    row.missCost?.microUnits ?? '-', row.apiEquivalent?.microUnits ?? '-', row.priced,
    (row.apiEquivalent ?? row.pricedPart)?.microUnits ?? '-', (row.unpriced ?? []).map((item) => `${item.model}=${item.tokens}`).join('; ')]);
  return [
    ['key', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'reasoningTokens',
      'idleGaps', 'cursorBilled', 'cursorFreeRows', 'missCostMicroUnits', 'apiEquivalentMicroUnits', 'priced', 'pricedPartMicroUnits', 'unpriced'],
    ...rows,
  ].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

export function formatReportNdjson(document: ReportDocument): string {
  return document.rows.map((row) => JSON.stringify(row)).join('\n');
}
