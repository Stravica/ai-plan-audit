import { unpricedLine } from '../../../engine/src/report.js';
import { driftRowLines } from './drift.js';
import { quotaRowLines } from './quota.js';
import { rateSummaryLines } from './rate.js';
import { loadReceipt, type ReceiptDocument, type ReportReceiptDocument } from '../../../engine/src/receipts/index.js';

function total({ microUnits, pricedPart }: ReportReceiptDocument['total']): string {
  const shown = microUnits ?? pricedPart?.microUnits;
  if (shown === undefined) return 'unpriced';
  return `$${(shown / 1_000_000).toFixed(6)}${microUnits === null ? '+' : ''} (${shown} micro-USD)`;
}

export const formatReceipt = (receipt: ReceiptDocument): string => {
  if (receipt.kind === 'import') return [
    `# Receipt ${receipt.id}`, '', 'Kind: import', `Input schema: ${receipt.input.schema}`,
    `Source machines: ${receipt.input.sourceMachineIds.join(', ') || 'none'}`, `Records: ${receipt.input.records}`,
    `Records by vendor: ${Object.entries(receipt.input.recordsByVendor).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`,
    `Records by machine: ${Object.entries(receipt.input.recordsByMachine).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`,
    `Reader versions: ${receipt.input.readerVersions.join(', ') || 'none'}`,
    `At range: ${receipt.input.atRange.first ?? 'none'} to ${receipt.input.atRange.last ?? 'none'}`,
  ].join('\n');
  if (receipt.kind === 'cursorImport') return [
    `# Receipt ${receipt.id}`, '', 'Kind: cursorImport', `Input schema: ${receipt.input.schema}`,
    `Events: ${receipt.input.events}`, `Event dates: ${receipt.input.atRange.first ?? 'none'} to ${receipt.input.atRange.last ?? 'none'}`,
    `Cursor usage file dates: ${receipt.cursorSources?.billedUsage.first ?? 'none'} to ${receipt.cursorSources?.billedUsage.last ?? 'none'}`,
  ].join('\n');
  if (receipt.kind === 'reconcile') return [
    `# Receipt ${receipt.id}`, '', 'Kind: reconcile', `ccusage: ${receipt.ccusage.vendor} ${receipt.ccusage.version}`,
    `Corrections: ${receipt.auditTrail.map((item) => `${item.localDay}/${item.model}/${item.category}: ${item.reason}`).join('; ') || 'none'}`,
  ].join('\n');
  if (receipt.kind === 'quota' || receipt.kind === 'rate' || receipt.kind === 'drift') {
    // The command's own lines, from what the receipt keeps; a receipt of 0.1.0 keeps none.
    const lines = receipt.kind === 'quota' ? receipt.rows && quotaRowLines(receipt.rows)
      : receipt.kind === 'rate' ? receipt.summaries && rateSummaryLines(receipt.summaries) : receipt.rows && driftRowLines(receipt.rows);
    return [`# Receipt ${receipt.id}`, '', `Kind: ${receipt.kind}`, `Options: ${JSON.stringify(receipt.options)}`, ...(lines ? ['', ...lines] : [])].join('\n');
  }
  return [
    `# Receipt ${receipt.id}`, '', `Price snapshot: ${receipt.priceSnapshotId}`,
    `Tools: ${receipt.tools.map((tool) => `${tool.vendor} ${tool.readerVersion}`).join(', ') || 'none'}`,
    `Machines: ${receipt.machines.join(', ') || 'none'}`, `Accounts: ${receipt.accounts.map((item) => item ?? 'null').join(', ') || 'none'}`,
    `Date range: ${receipt.dateRange.since ?? 'start'} to ${receipt.dateRange.until ?? 'end'}`,
    `Unknown events: ${Object.entries(receipt.unknownEvents).map(([kind, count]) => `${kind}=${count}`).join(', ') || 'none'} (${receipt.unknownEventsScope})`,
    `Total: ${total(receipt.total)}`,
    ...(receipt.unpriced ?? []).map(unpricedLine),
    ...(receipt.cursorCoverage ?? []),
  ].join('\n');
};

export async function receiptById(storeOverride: string | undefined, id: string): Promise<ReceiptDocument | undefined> {
  return loadReceipt(storeOverride, id);
}
