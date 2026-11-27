import { buildReconcile, makeCorrection, readCcusage, type ParsedCcusage, type ReconcileCorrectionInput,
  type ReconcileDocument, type ReconcileOptions, type ReconcileRow, CcusageReadError } from '../../../engine/src/reconcile/index.js';
import { coverageLine } from '../../../engine/src/report.js';
import { openStore } from '../../../engine/src/store/index.js';
import type { Correction } from '../../../engine/src/store/index.js';
import type { ReconcileReceiptDocument } from '../../../engine/src/receipts/index.js';

export interface ReconcileResult {
  document: ReconcileDocument;
  parsed: ParsedCcusage;
}

const categoryDefinitions = {
  subagents: 'Claude records with a parent session; evidence count is records.',
  rewrittenTranscripts: 'Claude message groups with more than one stored envelope; evidence count is replaced groups.',
  unpriced: 'Records without a matching shipped price; evidence count is records and tokens remain explicit.',
  rounding: 'An equal-token cost difference of at most one micro-USD from source rounding.',
  priceTable: 'Equal token totals with a different ccusage and snapshot cost; evidence count is compared rows.',
  forksAndResumes: 'Codex parent sessions whose records continue another session; evidence count is sessions.',
  unknown: 'The exact residual after the evidenced categories; evidence count is one when a residual remains.',
};

export async function reconcileResult(storeOverride: string | undefined, file: string, options: ReconcileOptions,
  correctionInput?: ReconcileCorrectionInput, warning?: (value: string) => void): Promise<ReconcileResult> {
  const parsed = await readCcusage(file);
  if (options.vendor && options.vendor !== parsed.vendor) {
    throw new CcusageReadError('ccusageInvalid', `ccusage file is ${parsed.vendor}, not ${options.vendor}`);
  }
  const readonly = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let document: ReconcileDocument;
  let pending: Correction | undefined;
  try {
    const existing = readonly.corrections(parsed.sourceHash);
    if (correctionInput) {
      const candidate = makeCorrection(parsed, correctionInput);
      pending = existing.find((item) => item.id === candidate.id) ?? candidate;
    }
    const pendingId = pending?.id;
    document = buildReconcile(readonly, parsed, options, pending ? [...existing.filter((item) => item.id !== pendingId), pending] : existing);
  } finally { await readonly.close(); }
  if (pending) {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.insertCorrection(pending); } finally { await writable.close(); }
  }
  const receipt: ReconcileReceiptDocument = { schema: 'aiplanaudit.receipt.v1', kind: 'reconcile', id: document.receiptId,
    options: { ...options }, ccusage: document.ccusage, auditTrail: document.corrections, categoryDefinitions };
  try {
    const writable = await openStore(storeOverride ? { storeOverride } : {});
    try { writable.putReceipt({ id: receipt.id, inputsHash: receipt.id.slice(2), body: JSON.stringify(receipt), createdAt: document.generatedAt }); }
    finally { await writable.close(); }
  } catch (error) { warning?.(`receipt ${document.receiptId} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return { document, parsed };
}

const money = (value: number | null): string => value === null ? '-' : `$${(value / 1_000_000).toFixed(6)}`;

export function formatReconcileTable(document: ReconcileDocument): string {
  const lines = ['Scope  Day         Model                 Ours tokens  ccusage tokens  Difference  Ours USD   ccusage USD  Difference'];
  for (const row of document.rows) {
    lines.push(`${row.scope.padEnd(6)} ${row.day}  ${(row.model ?? 'all').padEnd(21)} ${String(row.ours.tokens.total).padStart(11)}  ${String(row.theirs.tokens.total).padStart(14)}  ${String(row.difference.totalTokens).padStart(10)}  ${money(row.ours.cost?.microUnits ?? null).padStart(9)}  ${money(row.theirs.cost?.microUnits ?? null).padStart(11)}  ${money(row.difference.costMicroUnits).padStart(10)}`);
    if (row.scope === 'model') for (const [category, value] of Object.entries(row.categories)) {
      lines.push(`  ${category}: tokens ${value.tokenDifference}, USD ${money(value.costMicroUnitsDifference)}, evidence ${value.evidenceCount}`);
    }
  }
  for (const quota of document.quotaObservations) lines.push(`quota ${quota.windowLabel}: ${quota.usedPercent}% observed ${quota.observedAt}, resets ${quota.resetsAt ?? 'gap'}`);
  lines.push(coverageLine(document.coverage), `receipt ${document.receiptId}`);
  return lines.join('\n');
}

const quote = (value: unknown): string => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export function formatReconcileCsv(document: ReconcileDocument): string {
  const header = ['scope', 'day', 'model', 'vendor', 'oursTokens', 'ccusageTokens', 'tokenDifference', 'oursCostMicroUnits',
    'ccusageCostMicroUnits', 'costMicroUnitsDifference', 'subagentsCount', 'rewrittenTranscriptsCount', 'unpricedCount', 'roundingCount', 'priceTableCount',
    'forksAndResumesCount', 'unknownCount'];
  const rows = document.rows.map((row) => [row.scope, row.day, row.model, row.vendor, row.ours.tokens.total, row.theirs.tokens.total,
    row.difference.totalTokens, row.ours.cost?.microUnits, row.theirs.cost?.microUnits, row.difference.costMicroUnits,
    row.categories.subagents.evidenceCount, row.categories.rewrittenTranscripts.evidenceCount, row.categories.unpriced.evidenceCount,
    row.categories.rounding.evidenceCount, row.categories.priceTable.evidenceCount,
    row.categories.forksAndResumes.evidenceCount, row.categories.unknown.evidenceCount]);
  return [header, ...rows].map((row) => row.map(quote).join(',')).join('\r\n');
}

export const formatReconcileNdjson = (document: ReconcileDocument): string =>
  document.rows.map((row: ReconcileRow) => JSON.stringify(row)).join('\n');
