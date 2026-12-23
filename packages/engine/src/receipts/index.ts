import type { DriftRow } from '../drift/index.js';
import type { QuotaRow } from '../quota/report.js';
import type { RateSummary } from '../rate/index.js';
import { priceSnapshot } from '../prices/index.js';
import { priceRecord } from '../prices/index.js';
import { isUnknownEvent } from '../readers/unknown.js';
import { coverageMachineScope, cursorCoverageSentences } from '../readers/cursor/coverage.js';
import { cursorBilledUsageContent, readReportData, type CursorSourceSpan, type ReportDocument, type ReportOptions,
  type ReportReceiptFacts, type UnpricedUsage, unpricedUsage } from '../report.js';
import { hashValue, openStore, recordContent, type OpenStoreOptions, type Store } from '../store/index.js';
import type { Correction } from '../store/index.js';

export interface ReportReceiptDocument {
  schema: 'aiplanaudit.receipt.v1'; kind: 'report'; id: string; reportArgs: ReportOptions; priceSnapshotId: string;
  priceSources: string[]; tools: Array<{ vendor: string; readerVersion: string }>;
  machines: string[]; accounts: Array<string | null>; dateRange: { since: string | null; until: string | null };
  heldFrom: Record<string, string | null>; dedupeRules: Record<string, string>; unknownEvents: Record<string, number>;
  unknownEventsScope: string;
  unpricedModels: string[]; total: { rows: number; currency: 'USD'; microUnits: number | null;
    // Not in a receipt of 0.1.0, as unpriced is not.
    pricedPart?: { currency: 'USD'; microUnits: number } | null };
  unpriced?: UnpricedUsage[];
  cursorBilled?: { amount: string; freeRows: number };
  cursorSources?: CursorSourceSpan;
  cursorCoverage?: string[];
}

export interface ImportReceiptDocument {
  schema: 'aiplanaudit.receipt.v1'; kind: 'import'; id: string;
  input: { schema: string; sourceMachineIds: string[]; records: number; recordsByVendor: Record<string, number>;
    recordsByMachine: Record<string, number>; readerVersions: string[]; atRange: { first: string | null; last: string | null } };
}

export interface CursorImportReceiptDocument {
  schema: 'aiplanaudit.receipt.v1'; kind: 'cursorImport'; id: string;
  input: { schema: string; events: number; atRange: { first: string | null; last: string | null } };
  cursorSources: { billedUsage: { first: string; last: string }; localLog: 'outside the span when neither --account nor --machine is used' } | null;
}

export interface QuotaReceiptDocument {
  schema: 'aiplanaudit.receipt.v1'; kind: 'quota'; id: string; options: Record<string, unknown>;
  // What was printed; a receipt of 0.1.0 has none, here and in the two below.
  rows?: QuotaRow[];
}

export interface RateReceiptDocument {
  schema: 'aiplanaudit.receipt.v1'; kind: 'rate'; id: string; options: Record<string, unknown>; summaries?: RateSummary[];
}

export interface DriftReceiptDocument {
  schema: 'aiplanaudit.receipt.v1'; kind: 'drift'; id: string; options: Record<string, unknown>; rows?: DriftRow[];
}

export interface ReconcileReceiptDocument {
  schema: 'aiplanaudit.receipt.v1'; kind: 'reconcile'; id: string; options: Record<string, unknown>;
  ccusage: { vendor: 'claude' | 'codex'; version: string; sourceHash: string; moneyRule: string };
  auditTrail: Correction[];
  categoryDefinitions: Record<string, string>;
}

export type ReceiptDocument = ReportReceiptDocument | ImportReceiptDocument | QuotaReceiptDocument | RateReceiptDocument | DriftReceiptDocument
  | ReconcileReceiptDocument | CursorImportReceiptDocument;

const BASE_DEDUPE_RULES = {
  claude: 'message id plus request id plus iteration index; the last line in a group wins',
  codex: 'response id, else session id plus cumulative-total digest',
};

const CURSOR_DEDUPE_RULE = 'Log entries use hashes of the path relative to logs/ and of the line. Usage file rows use a hash of all columns except User.';

const dedupeRules = (includeCursor: boolean): Record<string, string> => ({
  ...BASE_DEDUPE_RULES,
  ...(includeCursor ? { cursor: CURSOR_DEDUPE_RULE } : {}),
});

const cursorBilledTotal = (report: ReportDocument): { amount: string; freeRows: number } | null => {
  let hundredths = 0;
  let freeRows = 0;
  let seen = false;
  for (const row of report.rows) {
    if (!row.cursorBilled) continue;
    const [whole = '0', fraction = '00'] = row.cursorBilled.amount.split('.');
    hundredths += Number(whole) * 100 + Number(fraction);
    freeRows += row.cursorBilled.freeRows;
    seen = true;
  }
  return seen ? { amount: `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`, freeRows } : null;
};

function totals(report: ReportDocument): Pick<ReportReceiptDocument, 'total' | 'unpriced'> {
  const priced = report.rows.every((row) => row.apiEquivalent);
  const microUnits = report.rows.reduce((sum, row) => sum + ((row.apiEquivalent ?? row.pricedPart)?.microUnits ?? 0), 0);
  return {
    total: { rows: report.rows.length, currency: 'USD', microUnits: priced ? microUnits : null,
      pricedPart: priced || report.rows.some((row) => row.pricedPart) ? { currency: 'USD', microUnits } : null },
    unpriced: unpricedUsage(report.rows),
  };
}

export function makeReceipt(store: Store, report: ReportDocument, args: ReportOptions, data = readReportData(store, args)): ReportReceiptDocument {
  const records = data.records;
  const normalizedArgs = JSON.parse(JSON.stringify(args, Object.keys(args).sort())) as ReportOptions;
  const billed = [...(data.cursorBilledUsage ?? [])]
    .sort((left, right) => left.at.localeCompare(right.at) || left.eventDigest.localeCompare(right.eventDigest));
  const digestItems = [...records].sort((left, right) => left.id.localeCompare(right.id))
    .map((record) => `${billed.length > 0 ? 'record:' : ''}${recordContent(record)}`);
  for (const event of billed) digestItems.push(`cursorBilled:${cursorBilledUsageContent(event)}`);
  const digest = hashValue(digestItems.join('\n'));
  const unknownEvents: Record<string, number> = {};
  for (const event of data.rawEventAggregates) {
    if (isUnknownEvent(event.vendor, event.eventKind)) unknownEvents[event.eventKind] = (unknownEvents[event.eventKind] ?? 0) + event.count;
  }
  const heldFrom: Record<string, string | null> = {};
  for (const vendor of ['claude', 'codex']) {
    const instants = records.filter((record) => record.vendor === vendor).map((record) => record.at);
    heldFrom[vendor] = instants.sort()[0]?.slice(0, 10) ?? null;
  }
  const cursorInstants = records.filter((record) => record.vendor === 'cursor').map((record) => record.at)
    .concat((data.cursorBilledUsage ?? []).map((event) => event.at));
  if (cursorInstants.length > 0) heldFrom.cursor = cursorInstants.sort()[0]?.slice(0, 10) ?? null;
  if (typeof report.coverage.heldFrom === 'object' && report.coverage.heldFrom !== null && 'cursor' in report.coverage.heldFrom) {
    heldFrom.cursor = report.coverage.heldFrom.cursor ?? null;
  }
  const billedTotal = cursorBilledTotal(report);
  const cursorCoverage = report.coverage.cursorCoverage ? cursorCoverageSentences(report.coverage.cursorCoverage,
    coverageMachineScope(report.coverage.cursorCoverage.machineIds ?? report.coverage.machineIds,
      report.coverage.localMachineId)) : [];
  const body = {
    schema: 'aiplanaudit.receipt.v1' as const, kind: 'report' as const, reportArgs: normalizedArgs,
    priceSnapshotId: priceSnapshot.snapshotId, priceSources: [...new Set(priceSnapshot.rows.map((row) => row.sourceUrl))],
    tools: [...new Map(records.map((record) => [`${record.vendor}:${record.readerVersion}`, { vendor: record.vendor, readerVersion: record.readerVersion }])).values()],
    machines: [...new Set(records.map((record) => record.machineId))].sort(), accounts: [...new Set(records.map((record) => record.accountId))],
    dateRange: { since: args.since ?? null, until: args.until ?? null }, heldFrom,
    dedupeRules: dedupeRules(report.coverage.vendors.includes('cursor')),
    unknownEventsScope: 'this machine raw events only; imported records carry no raw events',
    unknownEvents, unpricedModels: [...new Set([
      ...records.filter((record) => !priceRecord(record).priced).map((record) => record.model ?? 'unknown'),
      ...(data.cursorBilledUsage ?? []).map((event) => event.model),
    ])].sort(),
    ...totals(report),
    ...(billedTotal ? { cursorBilled: billedTotal } : {}),
    ...(data.cursorSources ? { cursorSources: data.cursorSources } : {}),
    ...(cursorCoverage.length > 0 ? { cursorCoverage } : {}),
  };
  const inputsHash = hashValue(JSON.stringify({ digest, ...body }));
  return { ...body, id: `r-${inputsHash.slice(0, 24)}` };
}

export function makeReceiptFromFacts(report: ReportDocument, args: ReportOptions,
  facts: ReportReceiptFacts): ReportReceiptDocument {
  const normalizedArgs = JSON.parse(JSON.stringify(args, Object.keys(args).sort())) as ReportOptions;
  const unknownEvents: Record<string, number> = {};
  for (const event of facts.rawEventAggregates) {
    if (isUnknownEvent(event.vendor, event.eventKind)) unknownEvents[event.eventKind] = (unknownEvents[event.eventKind] ?? 0) + event.count;
  }
  const billedTotal = cursorBilledTotal(report);
  const cursorCoverage = report.coverage.cursorCoverage ? cursorCoverageSentences(report.coverage.cursorCoverage,
    coverageMachineScope(report.coverage.cursorCoverage.machineIds ?? report.coverage.machineIds,
      report.coverage.localMachineId)) : [];
  const body = {
    schema: 'aiplanaudit.receipt.v1' as const, kind: 'report' as const, reportArgs: normalizedArgs,
    priceSnapshotId: priceSnapshot.snapshotId, priceSources: [...new Set(priceSnapshot.rows.map((row) => row.sourceUrl))],
    tools: facts.tools, machines: facts.machines, accounts: facts.accounts,
    dateRange: { since: args.since ?? null, until: args.until ?? null }, heldFrom: facts.heldFrom,
    dedupeRules: dedupeRules(report.coverage.vendors.includes('cursor')),
    unknownEventsScope: 'this machine raw events only; imported records carry no raw events',
    unknownEvents, unpricedModels: facts.unpricedModels,
    ...totals(report),
    ...(billedTotal ? { cursorBilled: billedTotal } : {}),
    ...(facts.cursorSources ? { cursorSources: facts.cursorSources } : {}),
    ...(cursorCoverage.length > 0 ? { cursorCoverage } : {}),
  };
  const inputsHash = hashValue(JSON.stringify({ digest: facts.recordDigest, ...body }));
  return { ...body, id: `r-${inputsHash.slice(0, 24)}` };
}

export async function storeReceipt(storeOverride: string | undefined, receipt: ReportReceiptDocument,
  databaseOptions: Pick<OpenStoreOptions, 'forceWasm' | 'onPersist'> = {}): Promise<void> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), ...databaseOptions });
  try { store.putReceipt({ id: receipt.id, inputsHash: receipt.id.slice(2), body: JSON.stringify(receipt), createdAt: new Date().toISOString() }); }
  finally { await store.close(); }
}

export async function loadReceipt(storeOverride: string | undefined, id: string): Promise<ReceiptDocument | undefined> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  try { const row = store.receipt(id); return row ? JSON.parse(row.body) as ReceiptDocument : undefined; }
  finally { await store.close(); }
}
