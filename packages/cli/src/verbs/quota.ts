import { buildQuota, type QuotaDocument, type QuotaOptions, type QuotaRow } from '../../../engine/src/quota/report.js';
import { coverageLine } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';

export async function quotaResult(storeOverride: string | undefined, options: QuotaOptions, warning?: (value: string) => void): Promise<QuotaDocument> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let document: QuotaDocument;
  try { document = buildQuota(store, options); } finally { await store.close(); }
  try {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.putReceipt({ id: document.receiptId, inputsHash: document.receiptId.slice(2),
      body: JSON.stringify({ schema: 'aiplanaudit.receipt.v1', kind: 'quota', id: document.receiptId, options }),
      createdAt: document.generatedAt }); } finally { await writable.close(); }
  } catch (error) { warning?.(`receipt ${document.receiptId} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return document;
}

const cell = (row: QuotaRow): string[] => row.kind === 'gap'
  ? [row.vendor, row.windowLabel ?? '-', 'gap', '-', '-', '-']
  : [row.vendor, row.windowLabel, String(row.usedPercent), row.resetsAt ?? 'gap', row.observedAt, row.resetSinceObserved ? 'reset since observed' : ''];

export function formatQuotaTable(document: QuotaDocument): string {
  const lines = [['Vendor', 'Window', 'Used %', 'Resets at', 'Observed at', 'State'], ...document.rows.map(cell)];
  const widths = lines[0]?.map((_, index) => Math.max(...lines.map((row) => row[index]?.length ?? 0))) ?? [];
  return [...lines.map((row) => row.map((value, index) => index === 2 ? value.padStart(widths[index] ?? 0) : value.padEnd(widths[index] ?? 0)).join('  ')),
    coverageLine(document.coverage), `receipt ${document.receiptId}`].join('\n');
}

export const formatQuotaNdjson = (document: QuotaDocument): string => document.rows.map((row) => JSON.stringify(row)).join('\n');

export function formatQuotaCsv(document: QuotaDocument): string {
  const fields = ['kind', 'vendor', 'windowLabel', 'windowMinutes', 'usedPercent', 'resetsAt', 'observedAt', 'resetSinceObserved'];
  const quote = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [fields.join(','), ...document.rows.map((row) => fields.map((field) => quote((row as unknown as Record<string, unknown>)[field])).join(','))].join('\r\n');
}
