import { priceSnapshot } from '../prices/index.js';
import { isUnknownEvent } from '../readers/unknown.js';
import type { Coverage } from '../report.js';
import { hashValue, type QuotaObservation, type Store } from '../store/index.js';

export interface QuotaOptions {
  since?: string;
  until?: string;
  vendor?: string;
  account?: string;
  machine?: string;
  model?: string;
}

export type QuotaRow =
  | ({ kind: 'observation'; resetSinceObserved: boolean } & QuotaObservation)
  | { kind: 'gap'; vendor: string; machineId: string | null; accountId: string | null; windowLabel: string | null;
    windowMinutes: number | null; scope: string; after: string | null; before: string | null };

export interface QuotaDocument {
  schema: 'aiplanaudit.quota.v1';
  generatedAt: string;
  coverage: Coverage;
  receiptId: string | null;
  rows: QuotaRow[];
}

export interface QuotaGates {
  maxAgeSeconds?: number;
  failOver?: number;
  failOn?: 'warning' | 'critical';
}

export interface QuotaGateReason {
  code: 'missing' | 'stale' | 'inFuture' | 'overPercent' | 'overSeverity' | 'noSeverity';
  windowLabel?: string;
  scope?: string;
  usedPercent?: number;
  severity?: string | null;
}

export interface QuotaFreshness { vendor: string; newestObservedAt: string | null; maxAgeSeconds: number; fresh: boolean }

export interface QuotaVerdict {
  freshness?: QuotaFreshness;
  gate: { passed: boolean; reasons: QuotaGateReason[] };
  // For each reason, in the same order, the time of the reading it is about.
  observedAt: Array<string | null>;
  // Whether the store holds any reading the filters let through.
  held: boolean;
}

export const boundary = (value: string | undefined, end: boolean, now = Date.now()): number => {
  if (!value) return end ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
  const relative = /^(\d+)([dw])$/.exec(value);
  return relative ? now - Number(relative[1]) * (relative[2] === 'w' ? 7 : 1) * 86_400_000 : Date.parse(value);
};

const seriesKey = (row: QuotaObservation): string =>
  [row.vendor, row.machineId, row.accountId ?? '', row.windowMinutes ?? '', row.windowLabel, row.scope].join('\n');

const passesFilters = (row: QuotaObservation, options: QuotaOptions): boolean => row.windowLabel !== 'spend'
  && (!options.vendor || row.vendor === options.vendor) && (!options.account || row.accountId === options.account)
  && (!options.machine || row.machineId === options.machine) && (!options.model || row.scope === options.model);

export function buildQuota(store: Store, options: QuotaOptions, now = new Date()): QuotaDocument {
  const history = Boolean(options.since || options.until);
  const capturedNow = now.getTime();
  const since = boundary(options.since, false, capturedNow);
  const until = boundary(options.until, true, capturedNow);
  const rows: QuotaRow[] = [];
  const previous = new Map<string, QuotaObservation>();
  const latest = new Map<string, QuotaObservation>();
  const vendors = new Set<string>();
  const machineIds = new Set<string>();
  let held: string | null = null;
  for (const row of store.iterateQuotaObservations()) {
    if (!passesFilters(row, options) || Date.parse(row.observedAt) < since || Date.parse(row.observedAt) > until) continue;
    vendors.add(row.vendor);
    machineIds.add(row.machineId);
    held ??= row.observedAt.slice(0, 10);
    if (history) {
      const prior = previous.get(seriesKey(row));
      if (prior && row.windowMinutes && Date.parse(row.observedAt) - Date.parse(prior.observedAt) > row.windowMinutes * 60_000) {
        rows.push({ kind: 'gap', vendor: row.vendor, machineId: row.machineId, accountId: row.accountId,
          windowLabel: row.windowLabel, windowMinutes: row.windowMinutes, scope: row.scope,
          after: prior.observedAt, before: row.observedAt });
      }
      rows.push({ kind: 'observation', ...row,
        resetSinceObserved: row.resetsAt !== null && Date.parse(row.resetsAt) < now.getTime() });
      previous.set(seriesKey(row), row);
    } else {
      latest.set(seriesKey(row), row);
    }
  }
  if (!history) {
    for (const row of latest.values()) rows.push({ kind: 'observation', ...row,
      resetSinceObserved: row.resetsAt !== null && Date.parse(row.resetsAt) < now.getTime() });
  }
  const requested = options.vendor ? [options.vendor] : ['claude', 'codex'];
  for (const vendor of requested) if (!vendors.has(vendor)) {
    rows.push({ kind: 'gap', vendor, machineId: null, accountId: null, windowLabel: null,
      windowMinutes: null, scope: 'all-models', after: null, before: null });
  }
  rows.sort((left, right) => {
    const leftTime = left.kind === 'observation' ? left.observedAt : left.before ?? '';
    const rightTime = right.kind === 'observation' ? right.observedAt : right.before ?? '';
    return leftTime.localeCompare(rightTime) || left.vendor.localeCompare(right.vendor);
  });
  const digest = hashValue(JSON.stringify({ options, rows }));
  const receiptId = `r-${digest.slice(0, 24)}`;
  const unknownEventTypes = new Set(store.rawEventAggregates()
    .filter((event) => isUnknownEvent(event.vendor, event.eventKind)).map((event) => event.eventKind)).size;
  return {
    schema: 'aiplanaudit.quota.v1', generatedAt: now.toISOString(),
    coverage: { vendors: [...vendors].sort(), machineIds: [...machineIds].sort(), localMachineId: store.machineId,
      heldFrom: held, unknownEventTypes,
      priceSnapshotId: priceSnapshot.snapshotId, priceSnapshotDate: priceSnapshot.retrievedAt, includesUnpriced: false },
    receiptId, rows,
  };
}

const FUTURE_ALLOWANCE_MS = 5 * 60_000;
const UNKNOWN_WINDOW_MS = 7 * 86_400_000;
const severityRank = new Map([['normal', 0], ['warning', 1], ['critical', 2]]);

// Judges the newest reading of each limit, whatever --since and --until say. Whatever cannot be judged fails.
export function judgeQuota(store: Store, options: QuotaOptions & { vendor: string }, gates: QuotaGates, now = new Date()): QuotaVerdict {
  const time = now.getTime();
  const latest = new Map<string, QuotaObservation>();
  let newest: QuotaObservation | undefined;
  for (const row of store.iterateQuotaObservations()) {
    if (!passesFilters(row, options)) continue;
    latest.set(seriesKey(row), row);
    newest = row;
  }
  const inFuture = (row: QuotaObservation): boolean => Date.parse(row.observedAt) - time > FUTURE_ALLOWANCE_MS;
  const reasons: QuotaGateReason[] = [];
  const observedAt: Array<string | null> = [];
  const fail = (reason: QuotaGateReason, row?: QuotaObservation): void => { reasons.push(reason); observedAt.push(row?.observedAt ?? null); };
  const failLimit = (code: QuotaGateReason['code'], row: QuotaObservation): void => fail({ code, windowLabel: row.windowLabel, scope: row.scope,
    usedPercent: row.usedPercent, severity: row.severity ?? null }, row);

  let freshness: QuotaFreshness | undefined;
  if (gates.maxAgeSeconds !== undefined) {
    const old = newest !== undefined && time - Date.parse(newest.observedAt) > gates.maxAgeSeconds * 1_000;
    freshness = { vendor: options.vendor, newestObservedAt: newest?.observedAt ?? null, maxAgeSeconds: gates.maxAgeSeconds,
      fresh: newest !== undefined && !old && !inFuture(newest) };
    if (!newest) fail({ code: 'missing' });
    else if (old) fail({ code: 'stale' }, newest);
    else if (inFuture(newest)) fail({ code: 'inFuture' }, newest);
  }
  if (gates.failOver !== undefined || gates.failOn !== undefined) {
    const judged = [...latest.values()].filter((row) => row.resetsAt !== null ? !(Date.parse(row.resetsAt) < time)
      : time - Date.parse(row.observedAt) <= (row.windowMinutes ? row.windowMinutes * 60_000 : UNKNOWN_WINDOW_MS));
    if (judged.length === 0 && !reasons.some((reason) => reason.code === 'missing')) fail({ code: 'missing' });
    for (const row of judged) {
      if (inFuture(row)) { failLimit('inFuture', row); continue; }
      if (gates.failOver !== undefined && row.usedPercent >= gates.failOver) failLimit('overPercent', row);
      if (gates.failOn === undefined) continue;
      if (typeof row.severity !== 'string') failLimit('noSeverity', row);
      // A word not known here counts as over: it is compared as written and never guessed at.
      else if ((severityRank.get(row.severity) ?? Number.POSITIVE_INFINITY) >= (severityRank.get(gates.failOn) ?? 0)) failLimit('overSeverity', row);
    }
  }
  return { ...(freshness ? { freshness } : {}), gate: { passed: reasons.length === 0, reasons }, observedAt, held: latest.size > 0 };
}
