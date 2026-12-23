import { readFile, stat } from 'node:fs/promises';
import { priceRecord, priceSnapshot } from '../prices/index.js';
import { recordsFromEvent } from '../readers/claude/schema.js';
import { isUnknownEvent } from '../readers/unknown.js';
import type { Coverage } from '../report.js';
import { hashValue, localDay, recordContent, type Correction, type QuotaObservation, type ReconcileCategory,
  type RawEvent, type Store, type StoreRecord } from '../store/index.js';

export type ReconcileOutputCategory = ReconcileCategory | 'unpriced' | 'rounding';
export const RECONCILE_CATEGORIES: ReconcileOutputCategory[] = [
  'subagents', 'rewrittenTranscripts', 'unpriced', 'rounding', 'priceTable', 'forksAndResumes', 'unknown',
];
export const RECONCILE_ROUNDING_TOLERANCE_MICRO_USD = 1;
export const CCUSAGE_MAX_BYTES = 10 * 1024 * 1024;
export const RECONCILE_SEVERITIES = ['info', 'warn', 'error'] as const;
export type ReconcileSeverity = typeof RECONCILE_SEVERITIES[number];

export interface ReconcileOptions {
  since?: string;
  until?: string;
  vendor?: string;
  account?: string;
  machine?: string;
  model?: string;
  timeZone?: string;
  failOn?: ReconcileSeverity;
}

export interface ReconcileCorrectionInput {
  localDay: string;
  model: string;
  category: ReconcileCategory;
  tokenDelta: number;
  costMicroUnitsDelta: number;
  reason: string;
}

export interface ReconcileTokenTotals {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  reasoning: number;
  total: number;
}

export interface ReconcileAmount {
  tokens: ReconcileTokenTotals;
  cost: { currency: 'USD'; microUnits: number } | null;
  unpriced?: { records: number; tokens: number };
}

export interface CategoryDifference {
  tokenDifference: number;
  costMicroUnitsDifference: number | null;
  evidenceCount: number;
}

export interface ReconcileRow {
  scope: 'day' | 'model';
  day: string;
  model: string | null;
  vendor: 'claude' | 'codex';
  ours: ReconcileAmount;
  theirs: ReconcileAmount;
  difference: { totalTokens: number; costMicroUnits: number | null };
  categories: Record<ReconcileOutputCategory, CategoryDifference>;
}

export interface ReconcileFinding {
  kind: 'difference' | 'unknownDifference' | 'unpriced';
  severity: ReconcileSeverity;
  day: string;
  model: string;
  detail: string;
}

export interface ReconcileDocument {
  schema: 'aiplanaudit.reconcile.v1';
  generatedAt: string;
  ccusage: { vendor: 'claude' | 'codex'; version: '20.0.50'; sourceHash: string; moneyRule: string };
  coverage: Coverage;
  receiptId: string;
  quotaObservations: QuotaObservation[];
  rows: ReconcileRow[];
  findings: ReconcileFinding[];
  corrections: Correction[];
}

export interface ParsedCcusage {
  vendor: 'claude' | 'codex';
  sourceHash: string;
  rows: Array<{ day: string; model: string | null; amount: ReconcileAmount }>;
}

export class CcusageReadError extends Error {
  constructor(public readonly kind: 'ccusageUnreadable' | 'ccusageInvalid', message: string) { super(message); }
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function finiteNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new CcusageReadError('ccusageInvalid', `${name} must be a number`);
  return value;
}

function tokenCount(value: unknown, name: string): number {
  const found = finiteNumber(value, name);
  if (!Number.isSafeInteger(found) || found < 0) throw new CcusageReadError('ccusageInvalid', `${name} must be a non-negative integer`);
  return found;
}

function date(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new CcusageReadError('ccusageInvalid', `${name} must be YYYY-MM-DD`);
  return value;
}

function usd(value: unknown, name: string): { currency: 'USD'; microUnits: number } {
  const amount = finiteNumber(value, name);
  if (amount < 0) throw new CcusageReadError('ccusageInvalid', `${name} must not be negative`);
  return { currency: 'USD', microUnits: Math.round(amount * 1_000_000) };
}

function claudeTokens(value: Record<string, unknown>, prefix: string): ReconcileTokenTotals {
  const input = tokenCount(value.inputTokens, `${prefix}.inputTokens`);
  const output = tokenCount(value.outputTokens, `${prefix}.outputTokens`);
  const cacheCreation = tokenCount(value.cacheCreationTokens, `${prefix}.cacheCreationTokens`);
  const cacheRead = tokenCount(value.cacheReadTokens, `${prefix}.cacheReadTokens`);
  const total = tokenCount(value.totalTokens ?? input + output + cacheCreation + cacheRead, `${prefix}.totalTokens`);
  return { input, output, cacheCreation, cacheRead, reasoning: 0, total };
}

function codexTokens(value: Record<string, unknown>, prefix: string): ReconcileTokenTotals {
  const input = tokenCount(value.inputTokens, `${prefix}.inputTokens`);
  const output = tokenCount(value.outputTokens, `${prefix}.outputTokens`);
  const cacheCreation = tokenCount(value.cacheCreationTokens, `${prefix}.cacheCreationTokens`);
  const cacheRead = tokenCount(value.cacheReadTokens, `${prefix}.cacheReadTokens`);
  const reasoning = tokenCount(value.reasoningOutputTokens, `${prefix}.reasoningOutputTokens`);
  const total = tokenCount(value.totalTokens, `${prefix}.totalTokens`);
  return { input, output, cacheCreation, cacheRead, reasoning, total };
}

export function parseCcusage(bytes: string): ParsedCcusage {
  let parsed: unknown;
  try { parsed = JSON.parse(bytes); } catch { throw new CcusageReadError('ccusageInvalid', 'file is not JSON'); }
  const root = object(parsed);
  const totals = object(root?.totals);
  if (!root || !Array.isArray(root.daily) || !totals) throw new CcusageReadError('ccusageInvalid', 'file is not ccusage daily JSON');
  const vendor = 'totalCost' in totals ? 'claude' : 'costUSD' in totals ? 'codex' : undefined;
  if (!vendor) throw new CcusageReadError('ccusageInvalid', 'file is not a recognised ccusage daily shape');
  const rows: ParsedCcusage['rows'] = [];
  const seen = new Set<string>();
  const addRow = (row: ParsedCcusage['rows'][number]): void => {
    const rowKey = `${row.day}\u0000${row.model ?? ''}`;
    if (seen.has(rowKey)) throw new CcusageReadError('ccusageInvalid', 'ccusage repeats day and model');
    seen.add(rowKey);
    rows.push(row);
  };
  for (let index = 0; index < root.daily.length; index += 1) {
    const item = object(root.daily[index]);
    if (!item) throw new CcusageReadError('ccusageInvalid', `daily[${index}] must be an object`);
    const day = date(item.date, `daily[${index}].date`);
    if (vendor === 'claude') {
      const breakdowns = item.modelBreakdowns;
      if (!Array.isArray(breakdowns)) throw new CcusageReadError('ccusageInvalid', `daily[${index}].modelBreakdowns must be an array`);
      addRow({ day, model: null, amount: { tokens: claudeTokens(item, `daily[${index}]`), cost: usd(item.totalCost, `daily[${index}].totalCost`) } });
      for (let modelIndex = 0; modelIndex < breakdowns.length; modelIndex += 1) {
        const breakdown = object(breakdowns[modelIndex]);
        if (!breakdown || typeof breakdown.modelName !== 'string') throw new CcusageReadError('ccusageInvalid', `daily[${index}].modelBreakdowns[${modelIndex}] is invalid`);
        const tokens = claudeTokens({ ...breakdown,
          totalTokens: tokenCount(breakdown.inputTokens, 'inputTokens') + tokenCount(breakdown.outputTokens, 'outputTokens')
            + tokenCount(breakdown.cacheCreationTokens, 'cacheCreationTokens') + tokenCount(breakdown.cacheReadTokens, 'cacheReadTokens'),
        }, `daily[${index}].modelBreakdowns[${modelIndex}]`);
        tokenCount(breakdown.cacheCreation1hTokens, `daily[${index}].modelBreakdowns[${modelIndex}].cacheCreation1hTokens`);
        addRow({ day, model: breakdown.modelName, amount: { tokens, cost: usd(breakdown.cost, `daily[${index}].modelBreakdowns[${modelIndex}].cost`) } });
      }
    } else {
      const models = object(item.models);
      if (!models) throw new CcusageReadError('ccusageInvalid', `daily[${index}].models must be an object`);
      addRow({ day, model: null, amount: { tokens: codexTokens(item, `daily[${index}]`), cost: usd(item.costUSD, `daily[${index}].costUSD`) } });
      for (const [model, modelValue] of Object.entries(models)) {
        const breakdown = object(modelValue);
        if (!breakdown || typeof breakdown.isFallback !== 'boolean') throw new CcusageReadError('ccusageInvalid', `daily[${index}].models.${model} is invalid`);
        addRow({ day, model, amount: { tokens: codexTokens(breakdown, `daily[${index}].models.${model}`), cost: null } });
      }
    }
  }
  const totalAmount: ReconcileAmount = vendor === 'claude'
    ? { tokens: claudeTokens(totals, 'totals'), cost: usd(totals.totalCost, 'totals.totalCost') }
    : { tokens: codexTokens(totals, 'totals'), cost: usd(totals.costUSD, 'totals.costUSD') };
  const dailyTotal = addAmounts(rows.filter((row) => row.model === null).map((row) => row.amount));
  const tokenKeys = Object.keys(totalAmount.tokens) as Array<keyof ReconcileTokenTotals>;
  if (tokenKeys.some((field) => dailyTotal.tokens[field] !== totalAmount.tokens[field])
    || !totalAmount.cost
    || Math.abs((dailyTotal.cost?.microUnits ?? 0) - totalAmount.cost.microUnits) > RECONCILE_ROUNDING_TOLERANCE_MICRO_USD) {
    throw new CcusageReadError('ccusageInvalid', 'ccusage daily rows do not sum to totals');
  }
  return { vendor, sourceHash: hashValue(bytes), rows };
}

export async function readCcusage(file: string): Promise<ParsedCcusage> {
  let bytes: string;
  try {
    const fileStat = await stat(file);
    if (fileStat.size > CCUSAGE_MAX_BYTES) {
      throw new CcusageReadError('ccusageInvalid', `ccusage file exceeds ${CCUSAGE_MAX_BYTES} bytes`);
    }
    bytes = await readFile(file, 'utf8');
  }
  catch (error) {
    if (error instanceof CcusageReadError) throw error;
    throw new CcusageReadError('ccusageUnreadable', `ccusage file cannot be read: ${(error as NodeJS.ErrnoException).code ?? 'IO'}`);
  }
  return parseCcusage(bytes);
}

const zeroTokens = (): ReconcileTokenTotals => ({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0, total: 0 });
const emptyAmount = (): ReconcileAmount => ({ tokens: zeroTokens(), cost: { currency: 'USD', microUnits: 0 },
  unpriced: { records: 0, tokens: 0 } });

function recordTokens(record: StoreRecord): ReconcileTokenTotals {
  return { input: record.inputTokens, output: record.outputTokens,
    cacheCreation: record.cacheWrite5mTokens + record.cacheWrite1hTokens, cacheRead: record.cacheReadTokens,
    reasoning: record.reasoningTokens, total: record.inputTokens + record.outputTokens + record.cacheReadTokens
      + record.cacheWrite5mTokens + record.cacheWrite1hTokens };
}

function amountForRecords(records: StoreRecord[]): ReconcileAmount {
  const tokens = zeroTokens();
  let microUnits = 0;
  let pricedRecords = 0;
  let unpricedRecords = 0;
  let unpricedTokens = 0;
  for (const record of records) {
    const item = recordTokens(record);
    for (const key of Object.keys(tokens) as Array<keyof ReconcileTokenTotals>) tokens[key] += item[key];
    const price = priceRecord(record);
    if (!price.priced) { unpricedRecords += 1; unpricedTokens += item.total; }
    else { pricedRecords += 1; microUnits += price.microUnits ?? 0; }
  }
  return { tokens, cost: pricedRecords > 0 ? { currency: 'USD', microUnits } : null,
    unpriced: { records: unpricedRecords, tokens: unpricedTokens } };
}

function addAmounts(values: ReconcileAmount[]): ReconcileAmount {
  const tokens = zeroTokens();
  let cost = 0;
  let priced = false;
  let unpricedRecords = 0;
  let unpricedTokens = 0;
  for (const value of values) {
    for (const key of Object.keys(tokens) as Array<keyof ReconcileTokenTotals>) tokens[key] += value.tokens[key];
    if (value.cost) { priced = true; cost += value.cost.microUnits; }
    unpricedRecords += value.unpriced?.records ?? 0;
    unpricedTokens += value.unpriced?.tokens ?? 0;
  }
  return { tokens, cost: priced ? { currency: 'USD', microUnits: cost } : null,
    unpriced: { records: unpricedRecords, tokens: unpricedTokens } };
}

function optionDayBounds(options: ReconcileOptions, now: number): { since?: string; until?: string } {
  const dayBoundary = (value: string | undefined, end: boolean): string | undefined => {
    if (!value) return undefined;
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const relative = /^(\d+)([dw])$/.exec(value);
    if (!relative) return localDay(value, options.timeZone);
    const milliseconds = Number(relative[1]) * (relative[2] === 'w' ? 7 : 1) * 86_400_000;
    return localDay(new Date(now - milliseconds + (end ? 86_399_999 : 0)).toISOString(), options.timeZone);
  };
  const since = dayBoundary(options.since, false);
  const until = dayBoundary(options.until, true);
  return { ...(since ? { since } : {}), ...(until ? { until } : {}) };
}

function relevantRecords(store: Store, parsed: ParsedCcusage, options: ReconcileOptions, now: number): StoreRecord[] {
  const days = parsed.rows.map((row) => row.day);
  const bounds = optionDayBounds(options, now);
  const sortedDays = [...new Set(days)].sort();
  const first = sortedDays[0];
  const last = sortedDays.at(-1);
  const querySince = first ? new Date(Date.parse(`${first}T00:00:00.000Z`) - 2 * 86_400_000).toISOString() : undefined;
  const queryUntil = last ? new Date(Date.parse(`${last}T23:59:59.999Z`) + 2 * 86_400_000).toISOString() : undefined;
  return store.queryRecords({ ...(querySince ? { since: querySince } : {}), ...(queryUntil ? { until: queryUntil } : {}),
    vendor: parsed.vendor, ...(options.account ? { account: options.account } : {}),
    ...(options.machine ? { machine: options.machine } : {}), ...(options.model ? { model: options.model } : {}) }).filter((record) =>
    record.vendor === parsed.vendor
    && (!options.account || record.accountId === options.account) && (!options.machine || record.machineId === options.machine)
    && (!options.model || record.model === options.model)
    && days.includes(localDay(record.at, options.timeZone))
    && (!bounds.since || localDay(record.at, options.timeZone) >= bounds.since)
    && (!bounds.until || localDay(record.at, options.timeZone) <= bounds.until));
}

interface Candidate { tokens: number; cost: number | null; count: number }
type CandidateMap = Map<string, Candidate>;
const key = (day: string, model: string | null): string => `${day}\u0000${model ?? ''}`;

function addCandidate(map: CandidateMap, day: string, model: string, candidate: Candidate): void {
  for (const itemKey of [key(day, model), key(day, null)]) {
    const found = map.get(itemKey) ?? { tokens: 0, cost: 0, count: 0 };
    found.tokens += candidate.tokens;
    found.cost = found.cost === null || candidate.cost === null ? null : found.cost + candidate.cost;
    found.count += candidate.count;
    map.set(itemKey, found);
  }
}

function recordCandidates(records: StoreRecord[], predicate: (record: StoreRecord) => boolean, countSessions = false,
  timeZone?: string): CandidateMap {
  const result: CandidateMap = new Map();
  const selected = records.filter(predicate);
  const groups = countSessions
    ? [...new Set(selected.map((record) => record.sessionId))].map((sessionId) => selected.filter((record) => record.sessionId === sessionId))
    : selected.map((record) => [record]);
  for (const group of groups) {
    const first = group[0];
    if (!first || !first.model) continue;
    const amount = amountForRecords(group);
    addCandidate(result, localDay(first.at, timeZone), first.model,
      { tokens: amount.tokens.total, cost: amount.cost?.microUnits ?? null, count: 1 });
  }
  return result;
}

function rewrittenCandidates(store: Store, records: StoreRecord[], timeZone?: string): CandidateMap {
  const result: CandidateMap = new Map();
  const allowed = new Map(records.map((record) => [record.id, record]));
  const groups = new Map<string, StoreRecord[]>();
  const sourceFiles = [...new Set(records.filter((record) => record.vendor === 'claude').map((record) => record.sourceFile))];
  const events: RawEvent[] = [];
  for (let index = 0; index < sourceFiles.length; index += 500) {
    const chunk = sourceFiles.slice(index, index + 500);
    if (chunk.length > 0) events.push(...store.database.all<RawEvent>(`SELECT * FROM rawEvents
      WHERE vendor = 'claude' AND becameRecord = 1 AND sourceFile IN (${chunk.map(() => '?').join(', ')})
      ORDER BY sourceFile, sourceOffset`, chunk));
  }
  for (const event of events) {
    let envelope: unknown;
    try { envelope = JSON.parse(event.envelope); } catch { continue; }
    const derived = recordsFromEvent(envelope, { machineId: 'synthetic', sourceFile: event.sourceFile, sourceOffset: event.sourceOffset });
    for (const record of derived) {
      const itemKey = `${event.sourceFile}\n${record.id}`;
      const rows = groups.get(itemKey) ?? [];
      rows.push(record);
      groups.set(itemKey, rows);
    }
  }
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    rows.sort((left, right) => left.sourceOffset - right.sourceOffset);
    const first = rows[0];
    const final = first ? allowed.get(first.id) : undefined;
    if (!first || !final || !final.model) continue;
    const firstAmount = amountForRecords([first]);
    const finalAmount = amountForRecords([final]);
    addCandidate(result, localDay(final.at, timeZone), final.model, {
      tokens: finalAmount.tokens.total - firstAmount.tokens.total,
      cost: finalAmount.cost && firstAmount.cost ? finalAmount.cost.microUnits - firstAmount.cost.microUnits : null,
      count: 1,
    });
  }
  return result;
}

function toward(difference: number, candidate: number): number {
  if (difference === 0 || candidate === 0 || Math.sign(difference) !== Math.sign(candidate)) return 0;
  return Math.sign(difference) * Math.min(Math.abs(difference), Math.abs(candidate));
}

function emptyCategories(costKnown: boolean): Record<ReconcileOutputCategory, CategoryDifference> {
  return Object.fromEntries(RECONCILE_CATEGORIES.map((category) => [category,
    { tokenDifference: 0, costMicroUnitsDifference: costKnown ? 0 : null, evidenceCount: 0 }])) as Record<ReconcileOutputCategory, CategoryDifference>;
}

function makeCategories(totalTokens: number, totalCost: number | null, rowKey: string,
  maps: Record<'subagents' | 'rewrittenTranscripts' | 'forksAndResumes', CandidateMap>,
  unpriced: { records: number; tokens: number }): Record<ReconcileOutputCategory, CategoryDifference> {
  const categories = emptyCategories(totalCost !== null);
  let tokenRemainder = totalTokens;
  let costRemainder = totalCost;
  const unpricedTokens = toward(tokenRemainder, unpriced.tokens);
  categories.unpriced = { tokenDifference: unpriced.tokens, costMicroUnitsDifference: null, evidenceCount: unpriced.records };
  tokenRemainder -= unpricedTokens;
  for (const category of ['subagents', 'rewrittenTranscripts', 'forksAndResumes'] as const) {
    const candidate = maps[category].get(rowKey);
    if (!candidate) continue;
    const tokens = toward(tokenRemainder, candidate.tokens);
    const cost = costRemainder === null || candidate.cost === null ? null : toward(costRemainder, candidate.cost);
    categories[category] = { tokenDifference: tokens, costMicroUnitsDifference: cost, evidenceCount: candidate.count };
    tokenRemainder -= tokens;
    if (costRemainder !== null && cost !== null) costRemainder -= cost;
  }
  if (tokenRemainder === 0 && costRemainder !== null && Math.abs(costRemainder) <= RECONCILE_ROUNDING_TOLERANCE_MICRO_USD
    && costRemainder !== 0) {
    categories.rounding = { tokenDifference: 0, costMicroUnitsDifference: costRemainder, evidenceCount: 1 };
    costRemainder = 0;
  }
  if (tokenRemainder === 0 && costRemainder !== null && costRemainder !== 0) {
    categories.priceTable = { tokenDifference: 0, costMicroUnitsDifference: costRemainder, evidenceCount: 1 };
    costRemainder = 0;
  }
  categories.unknown = { tokenDifference: tokenRemainder, costMicroUnitsDifference: costRemainder,
    evidenceCount: tokenRemainder !== 0 || (costRemainder !== null && costRemainder !== 0) ? 1 : 0 };
  return categories;
}

function correctionMatches(correction: Correction, scope: 'day' | 'model', day: string, model: string | null): boolean {
  return correction.localDay === day && (scope === 'day' || correction.model === model);
}

export function makeCorrection(parsed: ParsedCcusage, input: ReconcileCorrectionInput, now = new Date()): Correction {
  const identity = JSON.stringify({ sourceHash: parsed.sourceHash, vendor: parsed.vendor, ...input });
  return { id: `c-${hashValue(identity).slice(0, 24)}`, sourceHash: parsed.sourceHash, vendor: parsed.vendor,
    localDay: input.localDay, model: input.model, category: input.category, tokenDelta: input.tokenDelta,
    costMicroUnitsDelta: input.costMicroUnitsDelta, reason: input.reason, author: 'user', createdAt: now.toISOString() };
}

export function buildReconcile(store: Store, parsed: ParsedCcusage, options: ReconcileOptions,
  corrections: Correction[], now = new Date()): ReconcileDocument {
  const bounds = optionDayBounds(options, now.getTime());
  const records = relevantRecords(store, parsed, options, now.getTime());
  const maps = {
    subagents: recordCandidates(records, (record) => record.vendor === 'claude' && record.parentSessionId !== null, false, options.timeZone),
    rewrittenTranscripts: rewrittenCandidates(store, records, options.timeZone),
    forksAndResumes: recordCandidates(records, (record) => record.vendor === 'codex' && record.parentSessionId !== null, true, options.timeZone),
  };
  const selectedTheirs = options.model ? parsed.rows.filter((row) => row.model === options.model) : parsed.rows;
  if (options.model) for (const day of [...new Set(selectedTheirs.map((row) => row.day))]) {
    const values = selectedTheirs.filter((row) => row.day === day).map((row) => row.amount);
    selectedTheirs.push({ day, model: null, amount: addAmounts(values) });
  }
  const theirs = new Map(selectedTheirs.filter((row) =>
    (!bounds.since || row.day >= bounds.since) && (!bounds.until || row.day <= bounds.until))
    .map((row) => [key(row.day, row.model), row]));
  const ours = new Map<string, { day: string; model: string | null; amount: ReconcileAmount }>();
  const byModel = new Map<string, StoreRecord[]>();
  for (const record of records) {
    const day = localDay(record.at, options.timeZone);
    const itemKey = key(day, record.model ?? 'unknown');
    const values = byModel.get(itemKey) ?? [];
    values.push(record);
    byModel.set(itemKey, values);
  }
  for (const [itemKey, values] of byModel) {
    const first = values[0];
    if (first) ours.set(itemKey, { day: localDay(first.at, options.timeZone), model: first.model ?? 'unknown', amount: amountForRecords(values) });
  }
  for (const day of [...new Set([...ours.values()].map((row) => row.day))]) {
    const values = [...ours.values()].filter((row) => row.day === day).map((row) => row.amount);
    ours.set(key(day, null), { day, model: null, amount: addAmounts(values) });
  }
  const rowKeys = [...new Set([...theirs.keys(), ...ours.keys()])].sort((left, right) => {
    const [leftDay = '', leftModel = ''] = left.split('\u0000');
    const [rightDay = '', rightModel = ''] = right.split('\u0000');
    return leftDay.localeCompare(rightDay) || (leftModel === '' ? -1 : rightModel === '' ? 1 : leftModel.localeCompare(rightModel));
  });
  const rows: ReconcileRow[] = rowKeys.map((itemKey) => {
    const own = ours.get(itemKey);
    const other = theirs.get(itemKey);
    const [day = '', modelValue = ''] = itemKey.split('\u0000');
    const model = modelValue || null;
    const scope = model === null ? 'day' as const : 'model' as const;
    const ownAmount = own?.amount ?? emptyAmount();
    const theirAmount = other?.amount ?? emptyAmount();
    const applicable = corrections.filter((correction) => correctionMatches(correction, scope, day, model));
    const correctionTokens = applicable.reduce((sum, correction) => sum + correction.tokenDelta, 0);
    const correctionCost = applicable.reduce((sum, correction) => sum + correction.costMicroUnitsDelta, 0);
    const correctedOurs: ReconcileAmount = { tokens: { ...ownAmount.tokens, total: ownAmount.tokens.total + correctionTokens },
      cost: ownAmount.cost ? { currency: 'USD', microUnits: ownAmount.cost.microUnits + correctionCost } : null,
      ...(ownAmount.unpriced ? { unpriced: ownAmount.unpriced } : {}) };
    const totalTokens = correctedOurs.tokens.total - theirAmount.tokens.total;
    const totalCost = correctedOurs.cost && theirAmount.cost ? correctedOurs.cost.microUnits - theirAmount.cost.microUnits : null;
    const categories = makeCategories(ownAmount.tokens.total - theirAmount.tokens.total,
      ownAmount.cost && theirAmount.cost ? ownAmount.cost.microUnits - theirAmount.cost.microUnits : null, itemKey, maps,
      ownAmount.unpriced ?? { records: 0, tokens: 0 });
    for (const correction of applicable) {
      const category = categories[correction.category];
      category.tokenDifference += correction.tokenDelta;
      if (category.costMicroUnitsDifference !== null) {
        category.costMicroUnitsDifference += correction.costMicroUnitsDelta;
      }
      category.evidenceCount += 1;
    }
    return { scope, day, model, vendor: parsed.vendor, ours: correctedOurs, theirs: theirAmount,
      difference: { totalTokens, costMicroUnits: totalCost }, categories };
  });
  const findings: ReconcileFinding[] = [];
  for (const row of rows.filter((item) => item.scope === 'model')) {
    const model = row.model ?? 'unknown';
    if (!row.ours.cost && row.ours.tokens.total > 0) findings.push({ kind: 'unpriced', severity: 'error', day: row.day, model, detail: 'our cost is unpriced' });
    const unknown = row.categories.unknown;
    if (unknown.tokenDifference !== 0 || (unknown.costMicroUnitsDifference !== null && unknown.costMicroUnitsDifference !== 0)) {
      findings.push({ kind: 'unknownDifference', severity: 'warn', day: row.day, model, detail: 'difference remains unknown' });
    } else if (row.difference.totalTokens !== 0 || (row.difference.costMicroUnits !== null && row.difference.costMicroUnits !== 0)) {
      findings.push({ kind: 'difference', severity: 'info', day: row.day, model, detail: 'difference is categorised' });
    }
  }
  const daySet = new Set(rows.map((row) => row.day));
  // Fetched readings are for quota, rate and drift. Here a limit has no scope beside it, so one model's would read as the week's.
  const quotaObservations = store.quotaObservations().filter((row) => row.vendor === parsed.vendor && row.source !== 'claudeUsage'
    && (!options.account || row.accountId === options.account) && (!options.machine || row.machineId === options.machine)
    && daySet.has(localDay(row.observedAt, options.timeZone)));
  const machineIds = [...new Set(records.map((record) => record.machineId))].sort();
  const unknownEventTypes = new Set(store.rawEventAggregates()
    .filter((event) => isUnknownEvent(event.vendor, event.eventKind)).map((event) => event.eventKind)).size;
  const coverage: Coverage = { vendors: records.length ? [parsed.vendor] : [], machineIds, localMachineId: store.machineId,
    heldFrom: records.map((record) => record.at).sort()[0]?.slice(0, 10) ?? null, unknownEventTypes,
    priceSnapshotId: priceSnapshot.snapshotId, priceSnapshotDate: priceSnapshot.retrievedAt,
    includesUnpriced: rows.some((row) => row.ours.cost === null && row.ours.tokens.total > 0) };
  const digest = hashValue(JSON.stringify({ options, sourceHash: parsed.sourceHash, records: records.map(recordContent),
    rows, corrections: corrections.map((correction) => correction.id) }));
  return { schema: 'aiplanaudit.reconcile.v1', generatedAt: now.toISOString(), ccusage: { vendor: parsed.vendor,
    version: '20.0.50', sourceHash: parsed.sourceHash, moneyRule: 'round USD to the nearest integer micro-USD' },
    coverage, receiptId: `r-${digest.slice(0, 24)}`, quotaObservations, rows, findings, corrections };
}

export function meetsFailOn(findings: ReconcileFinding[], threshold: ReconcileSeverity | undefined): boolean {
  if (!threshold) return false;
  const rank = (severity: ReconcileSeverity): number => RECONCILE_SEVERITIES.indexOf(severity);
  return findings.some((finding) => rank(finding.severity) >= rank(threshold));
}
