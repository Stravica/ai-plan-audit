import { createHash } from 'node:crypto';
import { priceRecord, priceSnapshot } from './prices/index.js';
import { coverageMachineScope, CURSOR_CACHE_WRITE_DURATION_SENTENCE, cursorCoverageSentences, cursorHeldFrom, readCursorCoverageSummary,
  type CursorCoverageInput } from './readers/cursor/coverage.js';
import { isUnknownEvent } from './readers/unknown.js';
import { localDay, type CursorBilledUsage, type CursorBilledUsageQuery, type CursorBilledUsageSpan,
  type RawEventAggregate, type RecordQuery, type Store, type StoreRecord } from './store/index.js';

export type ReportBy = 'day' | 'week' | 'month' | 'model' | 'session' | 'project';

export interface ReportOptions {
  by: ReportBy;
  tree: boolean;
  since?: string;
  until?: string;
  vendor?: string;
  account?: string;
  machine?: string;
  model?: string;
  timeZone?: string;
}

export interface ReportRow {
  key: string;
  parentSessionId?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  reasoningTokens: number;
  idleGaps: number;
  missCost: { currency: 'USD'; microUnits: number } | null;
  priced: boolean;
  apiEquivalent: { currency: 'USD'; microUnits: number } | null;
  cursorBilled?: { amount: string; freeRows: number };
}

export interface CursorSourceSpan {
  billedUsage: CursorBilledUsageSpan | CursorBilledUsageSpan[];
  localLog: 'outside the span when neither --account nor --machine is used' | 'outside the spans when neither --account nor --machine is used';
}

export interface Coverage {
  vendors: string[];
  machineIds: string[];
  localMachineId: string;
  heldFrom: string | null | Record<string, string | null>;
  unknownEventTypes: number;
  priceSnapshotId: string;
  priceSnapshotDate: string;
  includesUnpriced: boolean;
  cursorSources?: CursorSourceSpan;
  cursorCoverage?: CursorCoverageInput;
}

export interface ReportDocument {
  schema: 'aiplanaudit.report.v1';
  generatedAt: string;
  coverage: Coverage;
  rows: ReportRow[];
  sessionRows?: ReportRow[];
  receiptId?: string;
}

export const CURSOR_CACHE_WRITE_MARKER = '*';

const cursorCacheWriteRows = new WeakSet<ReportRow>();

export const reportRowHasCursorCacheWrites = (row: ReportRow): boolean => cursorCacheWriteRows.has(row);

function markCursorCacheWrites(row: ReportRow, present: boolean): ReportRow {
  if (present) cursorCacheWriteRows.add(row);
  return row;
}

export interface ReportData {
  records: StoreRecord[];
  rawEventAggregates: RawEventAggregate[];
  cursorBilledUsage?: CursorBilledUsage[];
  cursorSources?: CursorSourceSpan;
  cursorLogDates?: string[];
  cursorMachineIds?: string[];
}

export interface ReportReceiptFacts {
  recordDigest: string;
  rawEventAggregates: RawEventAggregate[];
  tools: Array<{ vendor: string; readerVersion: string }>;
  machines: string[];
  accounts: Array<string | null>;
  heldFrom: Record<string, string | null>;
  unpricedModels: string[];
  cursorSources?: CursorSourceSpan;
  cursorCoverage?: CursorCoverageInput;
}

export interface FoldedHtmlReportData {
  day: ReportDocument;
  week: ReportDocument;
  month: ReportDocument;
  model: ReportDocument;
  tree: ReportDocument;
  receiptFacts: ReportReceiptFacts;
  first: string | null;
  last: string | null;
  recordCount: number;
  inputTokens: number;
  sessions: number;
  sessionWeeks: Map<string, string>;
}

export interface FoldedReportData {
  document: ReportDocument;
  receiptFacts: ReportReceiptFacts;
}

export function cursorBilledUsageContent(event: CursorBilledUsage): string {
  return JSON.stringify({
    eventDigest: event.eventDigest, at: event.at, kind: event.kind, model: event.model, maxMode: event.maxMode,
    cacheWriteTokens: event.cacheWriteTokens, inputTokens: event.inputTokens, cacheReadTokens: event.cacheReadTokens,
    outputTokens: event.outputTokens, totalTokens: event.totalTokens, billedAmount: event.billedAmount, free: event.free,
  });
}

interface RowAccumulator {
  key: string;
  parentSessionId?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  reasoningTokens: number;
  idleGaps: number;
  missCostMicroUnits: number;
  apiEquivalentMicroUnits: number;
  priced: boolean;
  cursorBilledHundredths: number;
  cursorFreeRows: number;
  cursorBilledRows: number;
  cursorCacheWriteTokens: number;
  previousAt?: number;
  previousSessionId?: string | null;
}

const emptyAccumulator = (key: string, parentSessionId?: string | null): RowAccumulator => ({
  key, ...(parentSessionId !== undefined ? { parentSessionId } : {}), inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, idleGaps: 0,
  missCostMicroUnits: 0, apiEquivalentMicroUnits: 0, priced: true,
  cursorBilledHundredths: 0, cursorFreeRows: 0, cursorBilledRows: 0,
  cursorCacheWriteTokens: 0,
});

function addToAccumulator(target: RowAccumulator, record: StoreRecord,
  priced: ReturnType<typeof priceRecord>, parentSessionId?: string | null): void {
  if (target.parentSessionId === undefined && parentSessionId !== undefined) target.parentSessionId = parentSessionId;
  target.inputTokens += record.inputTokens;
  target.outputTokens += record.outputTokens;
  target.cacheReadTokens += record.cacheReadTokens;
  target.cacheWrite5mTokens += record.cacheWrite5mTokens;
  if (record.vendor === 'cursor') target.cursorCacheWriteTokens += record.cacheWrite5mTokens;
  target.cacheWrite1hTokens += record.cacheWrite1hTokens;
  target.reasoningTokens += record.reasoningTokens;
  const at = Date.parse(record.at);
  if (target.previousSessionId === record.sessionId && target.previousAt !== undefined && at - target.previousAt > 30 * 60 * 1000) {
    target.idleGaps += 1;
  }
  target.previousAt = at;
  target.previousSessionId = record.sessionId;
  const hasPricedTokens = record.inputTokens + record.outputTokens + record.cacheReadTokens
    + record.cacheWrite5mTokens + record.cacheWrite1hTokens > 0;
  if (!priced.priced && hasPricedTokens) target.priced = false;
  target.missCostMicroUnits += priced.missCostMicroUnits ?? 0;
  target.apiEquivalentMicroUnits += priced.microUnits ?? 0;
}

function finishAccumulator(value: RowAccumulator): ReportRow {
  return markCursorCacheWrites({
    key: value.key,
    ...(value.parentSessionId !== undefined ? { parentSessionId: value.parentSessionId } : {}),
    inputTokens: value.inputTokens, outputTokens: value.outputTokens, cacheReadTokens: value.cacheReadTokens,
    cacheWrite5mTokens: value.cacheWrite5mTokens, cacheWrite1hTokens: value.cacheWrite1hTokens,
    reasoningTokens: value.reasoningTokens, idleGaps: value.idleGaps,
    missCost: value.priced ? { currency: 'USD', microUnits: value.missCostMicroUnits } : null,
    priced: value.priced,
    apiEquivalent: value.priced ? { currency: 'USD', microUnits: value.apiEquivalentMicroUnits } : null,
    ...(value.cursorBilledRows > 0 ? { cursorBilled: {
      amount: `${Math.floor(value.cursorBilledHundredths / 100)}.${String(value.cursorBilledHundredths % 100).padStart(2, '0')}`,
      freeRows: value.cursorFreeRows,
    } } : {}),
  }, value.cursorCacheWriteTokens > 0);
}

function startOfWeek(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - weekday + 1);
  return date.toISOString().slice(0, 10);
}

function keyFor(record: StoreRecord, options: ReportOptions): string {
  if (options.tree) return `${record.vendor}:${record.sessionId}`;
  if (options.by === 'session') return record.sessionId ?? 'unknown';
  if (options.by === 'model') return record.model ?? 'unknown';
  if (options.by === 'project') return record.projectKey ?? 'unknown';
  const day = localDay(record.at, options.timeZone);
  if (options.by === 'week') return startOfWeek(day);
  if (options.by === 'month') return day.slice(0, 7);
  return day;
}

function keyForCursorBilled(event: CursorBilledUsage, options: ReportOptions): string {
  if (options.tree) return 'cursor:import';
  if (options.by === 'session' || options.by === 'project') return 'cursor-import';
  if (options.by === 'model') return event.model;
  const day = localDay(event.at, options.timeZone);
  if (options.by === 'week') return startOfWeek(day);
  if (options.by === 'month') return day.slice(0, 7);
  return day;
}

function billedHundredths(amount: string): number {
  const [whole = '0', fraction = '00'] = amount.split('.');
  return Number(whole) * 100 + Number(fraction);
}

function addBilledToAccumulator(target: RowAccumulator, event: CursorBilledUsage): void {
  target.inputTokens += event.inputTokens ?? 0;
  target.outputTokens += event.outputTokens ?? 0;
  target.cacheReadTokens += event.cacheReadTokens ?? 0;
  target.cacheWrite5mTokens += event.cacheWriteTokens ?? 0;
  target.cursorCacheWriteTokens += event.cacheWriteTokens ?? 0;
  target.priced = false;
  target.cursorBilledHundredths += billedHundredths(event.billedAmount);
  target.cursorFreeRows += event.free ? 1 : 0;
  target.cursorBilledRows += 1;
}

const timestamp = (value: string, end = false, now = Date.now()): number => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
  const match = /^(\d+)([dw])$/.exec(value);
  if (match) return now - Number(match[1]) * (match[2] === 'w' ? 7 : 1) * 86_400_000;
  return Date.parse(value);
};

export function recordsForReport(records: StoreRecord[], options: ReportOptions): StoreRecord[] {
  const now = Date.now();
  const since = options.since ? timestamp(options.since, false, now) : Number.NEGATIVE_INFINITY;
  const until = options.until ? timestamp(options.until, true, now) : Number.POSITIVE_INFINITY;
  return records.filter((record) => {
    const at = Date.parse(record.at);
    return at >= since && at <= until
      && (!options.vendor || record.vendor === options.vendor)
      && (!options.account || record.accountId === options.account)
      && (!options.machine || record.machineId === options.machine)
      && (!options.model || record.model === options.model);
  });
}

export function reportRecordQuery(options: Partial<ReportOptions>, now = Date.now()): RecordQuery {
  const since = options.since ? new Date(timestamp(options.since, false, now)).toISOString() : undefined;
  const until = options.until ? new Date(timestamp(options.until, true, now)).toISOString() : undefined;
  return {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(options.vendor ? { vendor: options.vendor } : {}),
    ...(options.account ? { account: options.account } : {}),
    ...(options.machine ? { machine: options.machine } : {}),
    ...(options.model ? { model: options.model } : {}),
  };
}

function cursorBilledReportQuery(options: Partial<ReportOptions>, now = Date.now()): CursorBilledUsageQuery {
  const since = options.since ? new Date(timestamp(options.since, false, now)).toISOString() : undefined;
  const until = options.until ? new Date(timestamp(options.until, true, now)).toISOString() : undefined;
  return {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(options.model ? { model: options.model } : {}),
  };
}

const cursorSources = (store: Store): CursorSourceSpan | undefined => {
  const bounds = store.cursorBilledUsageBounds?.();
  const spans = store.cursorBilledUsageSpans?.() ?? (bounds ? [bounds] : []);
  if (spans.length === 0) return undefined;
  if (spans.length === 1) return { billedUsage: spans[0] as CursorBilledUsageSpan, localLog: 'outside the span when neither --account nor --machine is used' };
  return { billedUsage: spans, localLog: 'outside the spans when neither --account nor --machine is used' };
};

const sourceSpans = (sources: CursorSourceSpan): CursorBilledUsageSpan[] =>
  Array.isArray(sources.billedUsage) ? sources.billedUsage : [sources.billedUsage];

const outsideCursorImportSpan = (record: StoreRecord, sources: CursorSourceSpan | undefined): boolean =>
  record.vendor !== 'cursor' || !sources
    || !sourceSpans(sources).some((span) => record.at >= span.first && record.at <= span.last);

export function readReportData(store: Store, options: ReportOptions): ReportData {
  const readBilled = (!options.vendor || options.vendor === 'cursor') && !options.account && !options.machine;
  const sources = readBilled ? cursorSources(store) : undefined;
  const cursorBilledUsage = readBilled && store.cursorBilledUsage
    ? store.cursorBilledUsage(cursorBilledReportQuery(options)) : [];
  const queriedRecords = store.queryRecords(reportRecordQuery(options));
  const cursorRecords = queriedRecords.filter((record) => record.vendor === 'cursor');
  const cursorLogDates = cursorRecords.map((record) => record.at.slice(0, 10));
  const records = queriedRecords.filter((record) => outsideCursorImportSpan(record, sources));
  const scopedSources = records.some((record) => record.vendor === 'cursor') || cursorBilledUsage.length > 0 ? sources : undefined;
  return {
    records,
    rawEventAggregates: store.rawEventAggregates(),
    cursorBilledUsage,
    cursorLogDates,
    cursorMachineIds: [...new Set(cursorRecords.map((record) => record.machineId))].sort(),
    ...(scopedSources ? { cursorSources: scopedSources } : {}),
  };
}

function cursorCoverageInput(store: Store, cursorLogDates: string[], cursorMachineIds: string[],
  billedUsageSpans: CursorBilledUsageSpan[] | undefined, includeLocal: boolean): CursorCoverageInput {
  const stored = includeLocal ? readCursorCoverageSummary(store) : {
    conversations: 0, earliestConversationDate: null, earliestLogDate: null, recordsSeenForJoin: 0,
  };
  const earliestRecordDate = [...cursorLogDates].sort()[0] ?? null;
  const machineIds = new Set(cursorMachineIds);
  if (includeLocal && (stored.conversations > 0 || (billedUsageSpans?.length ?? 0) > 0)) machineIds.add(store.machineId);
  return {
    ...stored,
    earliestLogDate: earliestRecordDate && (!stored.earliestLogDate || earliestRecordDate < stored.earliestLogDate)
      ? earliestRecordDate : stored.earliestLogDate,
    hasLogRecords: cursorLogDates.length > 0,
    machineIds: [...machineIds].sort(),
    ...(billedUsageSpans?.length === 1
      ? { billedUsage: billedUsageSpans[0] as CursorBilledUsageSpan }
      : billedUsageSpans && billedUsageSpans.length > 1 ? { billedUsageSpans } : {}),
  };
}

const cursorPresent = (input: CursorCoverageInput): boolean =>
  input.conversations > 0 || input.hasLogRecords || Boolean(input.billedUsage) || (input.billedUsageSpans?.length ?? 0) > 0;

function coverageHeldFrom(vendors: ReadonlySet<string>, records: StoreRecord[], cursor: CursorCoverageInput,
  billedUsage: CursorBilledUsage[]): string | null | Record<string, string | null> {
  const allDates = [...records.map((record) => record.at), ...billedUsage.map((event) => event.at)].sort();
  if (!vendors.has('cursor')) return allDates[0]?.slice(0, 10) ?? null;
  const result: Record<string, string | null> = {};
  for (const vendor of [...vendors].sort()) {
    const vendorDates = records.filter((record) => record.vendor === vendor).map((record) => record.at)
      .concat(vendor === 'cursor' ? billedUsage.map((event) => event.at) : []).sort();
    result[vendor] = vendor === 'cursor' ? cursorHeldFrom(cursor) : vendorDates[0]?.slice(0, 10) ?? null;
  }
  result.cursor = cursorHeldFrom(cursor);
  return result;
}

function makeRow(key: string, records: StoreRecord[], parentSessionId?: string | null): ReportRow {
  const priced = records.map(priceRecord);
  const allPriced = priced.every((item, index) => item.priced || ((records[index]?.inputTokens ?? 0) + (records[index]?.outputTokens ?? 0)
    + (records[index]?.cacheReadTokens ?? 0) + (records[index]?.cacheWrite5mTokens ?? 0) + (records[index]?.cacheWrite1hTokens ?? 0) === 0));
  const ordered = [...records].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  let idleGaps = 0;
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (previous && current && current.sessionId === previous.sessionId && Date.parse(current.at) - Date.parse(previous.at) > 30 * 60 * 1000) idleGaps += 1;
  }
  const sum = (field: keyof StoreRecord): number => records.reduce((total, record) => total + Number(record[field] ?? 0), 0);
  return markCursorCacheWrites({
    key,
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheReadTokens: sum('cacheReadTokens'),
    cacheWrite5mTokens: sum('cacheWrite5mTokens'),
    cacheWrite1hTokens: sum('cacheWrite1hTokens'),
    reasoningTokens: sum('reasoningTokens'),
    idleGaps,
    missCost: allPriced ? { currency: 'USD', microUnits: priced.reduce((total, item) => total + (item.missCostMicroUnits ?? 0), 0) } : null,
    priced: allPriced,
    apiEquivalent: allPriced ? { currency: 'USD', microUnits: priced.reduce((total, item) => total + (item.microUnits ?? 0), 0) } : null,
  }, records.some((record) => record.vendor === 'cursor' && record.cacheWrite5mTokens > 0));
}

export function buildReport(store: Store, options: ReportOptions, data = readReportData(store, options)): ReportDocument {
  const records = data.records;
  const grouped = new Map<string, StoreRecord[]>();
  for (const record of records) {
    const key = keyFor(record, options);
    const bucket = grouped.get(key) ?? [];
    bucket.push(record);
    grouped.set(key, bucket);
  }
  const rowMap = new Map([...grouped.entries()].map(([key, values]) => {
    const parentRecord = options.tree ? values.find((record) => record.parentSessionId) : undefined;
    const parent = options.tree ? parentRecord?.parentSessionId ? `${parentRecord.vendor}:${parentRecord.parentSessionId}` : null : undefined;
    return [key, makeRow(key, values, parent)] as const;
  }));
  for (const event of data.cursorBilledUsage ?? []) {
    const key = keyForCursorBilled(event, options);
    const existing = rowMap.get(key);
    const accumulator = emptyAccumulator(key, options.tree ? null : undefined);
    if (existing) {
      accumulator.inputTokens = existing.inputTokens;
      accumulator.outputTokens = existing.outputTokens;
      accumulator.cacheReadTokens = existing.cacheReadTokens;
      accumulator.cacheWrite5mTokens = existing.cacheWrite5mTokens;
      accumulator.cacheWrite1hTokens = existing.cacheWrite1hTokens;
      accumulator.reasoningTokens = existing.reasoningTokens;
      accumulator.idleGaps = existing.idleGaps;
      accumulator.priced = existing.priced;
      accumulator.missCostMicroUnits = existing.missCost?.microUnits ?? 0;
      accumulator.apiEquivalentMicroUnits = existing.apiEquivalent?.microUnits ?? 0;
      accumulator.cursorBilledHundredths = existing.cursorBilled ? billedHundredths(existing.cursorBilled.amount) : 0;
      accumulator.cursorFreeRows = existing.cursorBilled?.freeRows ?? 0;
      accumulator.cursorBilledRows = existing.cursorBilled ? 1 : 0;
      accumulator.cursorCacheWriteTokens = reportRowHasCursorCacheWrites(existing) ? 1 : 0;
    }
    addBilledToAccumulator(accumulator, event);
    rowMap.set(key, finishAccumulator(accumulator));
  }
  const rows = [...rowMap.values()].sort((left, right) => left.key.localeCompare(right.key));
  const unknownTypes = new Set(data.rawEventAggregates.filter((event) => isUnknownEvent(event.vendor, event.eventKind)).map((event) => event.eventKind));
  const vendors = new Set(records.map((record) => record.vendor));
  if ((data.cursorBilledUsage?.length ?? 0) > 0) vendors.add('cursor');
  const cursorRecords = records.filter((record) => record.vendor === 'cursor');
  const cursor = cursorCoverageInput(store,
    data.cursorLogDates ?? cursorRecords.map((record) => record.at.slice(0, 10)),
    data.cursorMachineIds ?? [...new Set(cursorRecords.map((record) => record.machineId))],
    data.cursorSources ? sourceSpans(data.cursorSources) : undefined,
    !options.machine || options.machine === store.machineId);
  const includeCursorCoverage = (!options.vendor || options.vendor === 'cursor') && cursorPresent(cursor);
  if (includeCursorCoverage) vendors.add('cursor');
  return {
    schema: 'aiplanaudit.report.v1',
    generatedAt: new Date().toISOString(),
    coverage: {
      vendors: [...vendors].sort(),
      machineIds: [...new Set(records.map((record) => record.machineId))].sort(),
      localMachineId: store.machineId,
      heldFrom: coverageHeldFrom(vendors, records, cursor, data.cursorBilledUsage ?? []),
      unknownEventTypes: unknownTypes.size,
      priceSnapshotId: priceSnapshot.snapshotId,
      priceSnapshotDate: priceSnapshot.retrievedAt,
      includesUnpriced: rows.some((row) => !row.priced),
      ...(data.cursorSources ? { cursorSources: data.cursorSources } : {}),
      ...(includeCursorCoverage ? { cursorCoverage: cursor } : {}),
    },
    rows,
  };
}

export function foldReportData(store: Store, options: ReportOptions): FoldedReportData {
  const rows = new Map<string, RowAccumulator>();
  const vendors = new Set<string>();
  const machines = new Set<string>();
  const accounts = new Set<string | null>();
  const tools = new Map<string, { vendor: string; readerVersion: string }>();
  const unpricedModels = new Set<string>();
  const heldFrom: Record<string, string | null> = { claude: null, codex: null };
  const cursorLogDates: string[] = [];
  const cursorMachineIds = new Set<string>();
  let first: string | null = null;
  let billedEvents = 0;
  const query = reportRecordQuery(options);
  const readBilled = (!options.vendor || options.vendor === 'cursor') && !options.account && !options.machine;
  const sources = readBilled ? cursorSources(store) : undefined;
  for (const record of store.iterateRecords(query)) {
    if (record.vendor === 'cursor') {
      cursorLogDates.push(record.at.slice(0, 10));
      cursorMachineIds.add(record.machineId);
    }
    if (!outsideCursorImportSpan(record, sources)) continue;
    const recordDay = record.at.slice(0, 10);
    if (!first || recordDay < first) first = recordDay;
    vendors.add(record.vendor);
    machines.add(record.machineId);
    accounts.add(record.accountId);
    tools.set(`${record.vendor}:${record.readerVersion}`, { vendor: record.vendor, readerVersion: record.readerVersion });
    if (record.vendor === 'claude' || record.vendor === 'codex' || record.vendor === 'cursor') heldFrom[record.vendor] ??= recordDay;
    const priced = priceRecord(record);
    if (!priced.priced) unpricedModels.add(record.model ?? 'unknown');
    const key = keyFor(record, options);
    let accumulator = rows.get(key);
    if (!accumulator) {
      accumulator = emptyAccumulator(key);
      rows.set(key, accumulator);
    }
    addToAccumulator(accumulator, record, priced,
      options.tree && record.parentSessionId ? `${record.vendor}:${record.parentSessionId}` : undefined);
  }
  const billedQuery = cursorBilledReportQuery(options);
  if (readBilled && store.iterateCursorBilledUsage) {
    for (const event of store.iterateCursorBilledUsage(billedQuery)) {
      billedEvents += 1;
      const eventDay = event.at.slice(0, 10);
      if (!first || eventDay < first) first = eventDay;
      vendors.add('cursor');
      heldFrom.cursor ??= eventDay;
      unpricedModels.add(event.model);
      const key = keyForCursorBilled(event, options);
      let accumulator = rows.get(key);
      if (!accumulator) {
        accumulator = emptyAccumulator(key, options.tree ? null : undefined);
        rows.set(key, accumulator);
      }
      addBilledToAccumulator(accumulator, event);
    }
  }
  if (options.tree) {
    for (const accumulator of rows.values()) accumulator.parentSessionId ??= null;
  }
  const reportRows = [...rows.values()].sort((left, right) => left.key.localeCompare(right.key)).map(finishAccumulator);
  const rawEventAggregates = store.rawEventAggregates();
  const unknownTypes = new Set(rawEventAggregates.filter((event) => isUnknownEvent(event.vendor, event.eventKind))
    .map((event) => event.eventKind));
  const scopedSources = vendors.has('cursor') ? sources : undefined;
  const cursor = cursorCoverageInput(store, cursorLogDates, [...cursorMachineIds],
    scopedSources ? sourceSpans(scopedSources) : undefined, !options.machine || options.machine === store.machineId);
  const includeCursorCoverage = (!options.vendor || options.vendor === 'cursor') && cursorPresent(cursor);
  if (includeCursorCoverage) {
    vendors.add('cursor');
    heldFrom.cursor = cursorHeldFrom(cursor);
  }
  const coverageHeldFrom = (): string | null | Record<string, string | null> => {
    if (!vendors.has('cursor')) return first;
    const result: Record<string, string | null> = {};
    for (const vendor of [...vendors].sort()) result[vendor] = vendor === 'cursor' ? cursorHeldFrom(cursor) : heldFrom[vendor] ?? null;
    return result;
  };
  const document: ReportDocument = {
    schema: 'aiplanaudit.report.v1', generatedAt: new Date().toISOString(),
    coverage: {
      vendors: [...vendors].sort(), machineIds: [...machines].sort(), localMachineId: store.machineId,
      heldFrom: coverageHeldFrom(), unknownEventTypes: unknownTypes.size, priceSnapshotId: priceSnapshot.snapshotId,
      priceSnapshotDate: priceSnapshot.retrievedAt, includesUnpriced: reportRows.some((row) => !row.priced),
      ...(scopedSources ? { cursorSources: scopedSources } : {}),
      ...(includeCursorCoverage ? { cursorCoverage: cursor } : {}),
    },
    rows: reportRows,
  };
  const digest = createHash('sha256');
  let hasDigestRecord = false;
  for (const content of store.iterateRecordContentsById(query)) {
    const record = JSON.parse(content) as StoreRecord;
    if (!outsideCursorImportSpan(record, sources)) continue;
    if (hasDigestRecord) digest.update('\n');
    digest.update(`${billedEvents > 0 ? 'record:' : ''}${content}`);
    hasDigestRecord = true;
  }
  if (readBilled && store.iterateCursorBilledUsage) {
    for (const event of store.iterateCursorBilledUsage(billedQuery)) {
      if (hasDigestRecord) digest.update('\n');
      digest.update(`cursorBilled:${cursorBilledUsageContent(event)}`);
      hasDigestRecord = true;
    }
  }
  return {
    document,
    receiptFacts: {
      recordDigest: digest.digest('hex'), rawEventAggregates, tools: [...tools.values()], machines: [...machines].sort(),
      accounts: [...accounts], heldFrom, unpricedModels: [...unpricedModels].sort(),
      ...(scopedSources ? { cursorSources: scopedSources } : {}),
      ...(includeCursorCoverage ? { cursorCoverage: cursor } : {}),
    },
  };
}

export function foldHtmlReportData(store: Store, options: Omit<ReportOptions, 'by' | 'tree'> = {}): FoldedHtmlReportData {
  const maps = {
    day: new Map<string, RowAccumulator>(),
    week: new Map<string, RowAccumulator>(),
    month: new Map<string, RowAccumulator>(),
    model: new Map<string, RowAccumulator>(),
    tree: new Map<string, RowAccumulator>(),
  };
  const vendors = new Set<string>();
  const machines = new Set<string>();
  const accounts = new Set<string | null>();
  const tools = new Map<string, { vendor: string; readerVersion: string }>();
  const sessions = new Set<string>();
  const sessionWeeks = new Map<string, string>();
  const unpricedModels = new Set<string>();
  const heldFrom: Record<string, string | null> = { claude: null, codex: null };
  let first: string | null = null;
  let last: string | null = null;
  let recordCount = 0;
  let inputTokens = 0;
  let cursorBilledEvents = 0;
  const query = reportRecordQuery(options);
  const dayFormatter = new Intl.DateTimeFormat('en-CA', {
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const reportDay = (at: string): string => dayFormatter.format(new Date(at));
  const readBilled = (!options.vendor || options.vendor === 'cursor') && !options.account && !options.machine;
  const sources = readBilled ? cursorSources(store) : undefined;
  const cursorLogDates: string[] = [];
  const cursorMachineIds = new Set<string>();
  const add = (name: keyof typeof maps, key: string, record: StoreRecord,
    price: ReturnType<typeof priceRecord>, parent?: string | null): void => {
    let accumulator = maps[name].get(key);
    if (!accumulator) {
      accumulator = emptyAccumulator(key, parent);
      maps[name].set(key, accumulator);
    }
    addToAccumulator(accumulator, record, price, parent);
  };
  for (const record of store.iterateRecords(query)) {
    if (record.vendor === 'cursor') {
      cursorLogDates.push(record.at.slice(0, 10));
      cursorMachineIds.add(record.machineId);
    }
    if (!outsideCursorImportSpan(record, sources)) continue;
    recordCount += 1;
    inputTokens += record.inputTokens;
    const recordDay = record.at.slice(0, 10);
    if (!first || recordDay < first) first = recordDay;
    if (!last || recordDay > last) last = recordDay;
    vendors.add(record.vendor);
    machines.add(record.machineId);
    accounts.add(record.accountId);
    tools.set(`${record.vendor}:${record.readerVersion}`, { vendor: record.vendor, readerVersion: record.readerVersion });
    const sessionKey = `${record.vendor}:${record.sessionId}`;
    sessions.add(sessionKey);
    sessionWeeks.set(sessionKey, record.at);
    if (record.vendor === 'claude' || record.vendor === 'codex' || record.vendor === 'cursor') heldFrom[record.vendor] ??= recordDay;
    const price = priceRecord(record);
    if (!price.priced) unpricedModels.add(record.model ?? 'unknown');
    const day = reportDay(record.at);
    add('day', day, record, price);
    add('week', startOfWeek(day), record, price);
    add('month', day.slice(0, 7), record, price);
    add('model', record.model ?? 'unknown', record, price);
    add('tree', sessionKey, record, price, record.parentSessionId ? `${record.vendor}:${record.parentSessionId}` : null);
  }
  const billedQuery = cursorBilledReportQuery(options);
  if (readBilled && store.iterateCursorBilledUsage) {
    for (const event of store.iterateCursorBilledUsage(billedQuery)) {
      cursorBilledEvents += 1;
      recordCount += 1;
      inputTokens += event.inputTokens ?? 0;
      const eventDay = event.at.slice(0, 10);
      if (!first || eventDay < first) first = eventDay;
      if (!last || eventDay > last) last = eventDay;
      vendors.add('cursor');
      heldFrom.cursor ??= eventDay;
      unpricedModels.add(event.model);
      const sessionKey = 'cursor:import';
      sessions.add(sessionKey);
      sessionWeeks.set(sessionKey, event.at);
      const day = reportDay(event.at);
      const addEvent = (name: keyof typeof maps, key: string, parent?: string | null): void => {
        let accumulator = maps[name].get(key);
        if (!accumulator) {
          accumulator = emptyAccumulator(key, parent);
          maps[name].set(key, accumulator);
        }
        addBilledToAccumulator(accumulator, event);
      };
      addEvent('day', day);
      addEvent('week', startOfWeek(day));
      addEvent('month', day.slice(0, 7));
      addEvent('model', event.model);
      addEvent('tree', sessionKey, null);
    }
  }
  const rawEventAggregates = store.rawEventAggregates();
  const unknownTypes = new Set(rawEventAggregates.filter((event) => isUnknownEvent(event.vendor, event.eventKind))
    .map((event) => event.eventKind));
  const rows = (map: Map<string, RowAccumulator>): ReportRow[] => [...map.values()]
    .sort((left, right) => left.key.localeCompare(right.key)).map(finishAccumulator);
  const documents = {
    day: rows(maps.day), week: rows(maps.week), month: rows(maps.month), model: rows(maps.model), tree: rows(maps.tree),
  };
  const scopedSources = vendors.has('cursor') ? sources : undefined;
  const cursor = cursorCoverageInput(store, cursorLogDates, [...cursorMachineIds],
    scopedSources ? sourceSpans(scopedSources) : undefined, !options.machine || options.machine === store.machineId);
  const includeCursorCoverage = (!options.vendor || options.vendor === 'cursor') && cursorPresent(cursor);
  if (includeCursorCoverage) {
    vendors.add('cursor');
    heldFrom.cursor = cursorHeldFrom(cursor);
  }
  const generatedAt = new Date().toISOString();
  const document = (selectedRows: ReportRow[]): ReportDocument => ({
    schema: 'aiplanaudit.report.v1', generatedAt,
    coverage: {
      vendors: [...vendors].sort(), machineIds: [...machines].sort(), localMachineId: store.machineId,
      heldFrom: includeCursorCoverage ? { ...heldFrom } : first,
      unknownEventTypes: unknownTypes.size, priceSnapshotId: priceSnapshot.snapshotId,
      priceSnapshotDate: priceSnapshot.retrievedAt, includesUnpriced: selectedRows.some((row) => !row.priced),
      ...(scopedSources ? { cursorSources: scopedSources } : {}),
      ...(includeCursorCoverage ? { cursorCoverage: cursor } : {}),
    },
    rows: selectedRows,
  });
  const digest = createHash('sha256');
  let hasDigestRecord = false;
  for (const content of store.iterateRecordContentsById(query)) {
    const record = JSON.parse(content) as StoreRecord;
    if (!outsideCursorImportSpan(record, sources)) continue;
    if (hasDigestRecord) digest.update('\n');
    digest.update(`${cursorBilledEvents > 0 ? 'record:' : ''}${content}`);
    hasDigestRecord = true;
  }
  if (readBilled && store.iterateCursorBilledUsage) {
    for (const event of store.iterateCursorBilledUsage(billedQuery)) {
      if (hasDigestRecord) digest.update('\n');
      digest.update(`cursorBilled:${cursorBilledUsageContent(event)}`);
      hasDigestRecord = true;
    }
  }
  return {
    day: document(documents.day), week: document(documents.week), month: document(documents.month),
    model: document(documents.model), tree: document(documents.tree),
    receiptFacts: {
      recordDigest: digest.digest('hex'), rawEventAggregates, tools: [...tools.values()], machines: [...machines].sort(),
      accounts: [...accounts], heldFrom, unpricedModels: [...unpricedModels].sort(),
      ...(scopedSources ? { cursorSources: scopedSources } : {}),
      ...(includeCursorCoverage ? { cursorCoverage: cursor } : {}),
    },
    first, last, recordCount, inputTokens, sessions: sessions.size, sessionWeeks,
  };
}

export function coverageLine(coverage: Coverage, cursorCacheWriteMarker = false): string {
  const vendorName = (vendor: string): string => vendor[0]?.toUpperCase() + vendor.slice(1);
  const vendors = coverage.vendors.length > 0 ? coverage.vendors.map(vendorName).join(', ') : 'No vendor data';
  const localOnly = coverage.machineIds.length === 1 && coverage.machineIds[0] === coverage.localMachineId;
  const heldDates = typeof coverage.heldFrom === 'object' && coverage.heldFrom !== null
    ? Object.values(coverage.heldFrom).filter((value): value is string => Boolean(value)).sort() : [];
  const overallHeld = typeof coverage.heldFrom === 'string' ? coverage.heldFrom : heldDates[0] ?? null;
  const heldScope = coverageMachineScope(coverage.machineIds, coverage.localMachineId);
  const cursorHeldScope = coverage.cursorCoverage
    ? coverageMachineScope(coverage.cursorCoverage.machineIds ?? coverage.machineIds, coverage.localMachineId) : heldScope;
  const perVendorHeld = typeof coverage.heldFrom === 'object' && coverage.heldFrom !== null
    ? Object.entries(coverage.heldFrom)
      .filter(([vendor, value]) => Boolean(value) && (vendor !== 'cursor' || !coverage.cursorCoverage))
      .map(([vendor, value]) => `${vendorName(vendor)} held from ${value as string} ${heldScope}`).join('; ')
    : '';
  const held = typeof coverage.heldFrom === 'object' ? perVendorHeld ? `; ${perVendorHeld}` : ''
    : overallHeld ? ` held from ${overallHeld} ${heldScope}` : '';
  const unknownScope = localOnly || coverage.machineIds.length === 0 ? '' : '; unknown events are from this machine only';
  const unpriced = coverage.includesUnpriced ? '; includes unpriced models' : '';
  const cursor = coverage.cursorCoverage
    ? `; ${[
      ...cursorCoverageSentences(coverage.cursorCoverage, cursorHeldScope),
      ...(cursorCacheWriteMarker ? [CURSOR_CACHE_WRITE_DURATION_SENTENCE] : []),
    ].join('; ')}` : '';
  return `${vendors}${held}; ${coverage.unknownEventTypes} unknown event types (see doctor)${unknownScope}; prices ${coverage.priceSnapshotDate} snapshot ${coverage.priceSnapshotId}${unpriced}${cursor}`;
}
