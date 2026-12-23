import { priceRecord, priceSnapshot } from '../prices/index.js';
import { boundary } from '../quota/report.js';
import { isUnknownEvent } from '../readers/unknown.js';
import type { Coverage } from '../report.js';
import { hashValue, localDay, type QuotaObservation, type Store, type StoreRecord } from '../store/index.js';
import { ALL_MODELS_SCOPE } from '../quota/index.js';

export interface RateOptions {
  since?: string; until?: string; vendor?: string; account?: string; machine?: string; model?: string; timeZone?: string;
}

export interface TokenTotals {
  input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; reasoning: number; total: number;
}

export interface RatePair {
  series: { vendor: string; machineId: string; accountId: string | null; windowLabel: string; windowMinutes: number; scope: string };
  week: string;
  first: { observedAt: string; usedPercent: number; resetsAt: string | null };
  second: { observedAt: string; usedPercent: number; resetsAt: string | null };
  percentDelta: number;
  usable: boolean;
  reason: 'usable' | 'reset' | 'noRise' | 'noReset';
  tokens: TokenTotals;
  subagentTokens: number;
  cost: { currency: 'USD'; microUnits: number } | null;
  unpriced: boolean;
  models: string[];
}

export interface WeeklyRate {
  series: RatePair['series']; week: string; model: string | null; usablePairs: number; resetPairs: number; noRisePairs: number;
  // Pairs in which a reading has no reset time; left out when there is none.
  noResetPairs?: number;
  percentDelta: number; tokens: TokenTotals; tokensPerPercent: TokenTotals | null;
  costMicroUnits: number | null; apiEquivalentPerPercent: { currency: 'USD'; microUnits: number } | null;
  unpriced: boolean; subagentShare: number | null;
}

export interface RateSummary {
  series: RatePair['series']; currentWeek: string; model: string | null; current: WeeklyRate | null;
  median: { tokensPerPercent: TokenTotals; apiEquivalentPerPercent: { currency: 'USD'; microUnits: number } | null } | null;
  medianWeeks: string[]; trendPercent: number | null; status: 'ok' | 'not enough data';
}

export interface RateDocument {
  schema: 'aiplanaudit.rate.v1'; generatedAt: string; coverage: Coverage & { pairingNote: string }; receiptId: string | null;
  currentWeek: string; pairs: RatePair[]; weeks: WeeklyRate[]; summaries: RateSummary[];
}

const zeroTokens = (): TokenTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 0, total: 0 });
const addTokens = (target: TokenTotals, source: TokenTotals): void => {
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'reasoning', 'total'] as const) target[key] += source[key];
};
const tokensForRecord = (record: StoreRecord): TokenTotals => ({ input: record.inputTokens, output: record.outputTokens,
  cacheRead: record.cacheReadTokens, cacheWrite5m: record.cacheWrite5mTokens, cacheWrite1h: record.cacheWrite1hTokens,
  reasoning: record.reasoningTokens, total: record.inputTokens + record.outputTokens + record.cacheReadTokens
    + record.cacheWrite5mTokens + record.cacheWrite1hTokens });

function isoWeekFromUtcDate(date: Date): string {
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const year = date.getUTCFullYear();
  const first = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil((((date.getTime() - first.getTime()) / 86_400_000) + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function isoWeek(at: string, timeZone?: string): string {
  const day = localDay(at, timeZone);
  return isoWeekFromUtcDate(new Date(`${day}T00:00:00.000Z`));
}

function weekMonday(week: string): Date {
  const match = /^(\d{4})-W(\d{2})$/.exec(week);
  const year = Number(match?.[1]); const number = Number(match?.[2]);
  const fourth = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(fourth);
  monday.setUTCDate(fourth.getUTCDate() - (fourth.getUTCDay() || 7) + 1 + (number - 1) * 7);
  return monday;
}

function priorWeeks(current: string): string[] {
  const monday = weekMonday(current);
  return [4, 3, 2, 1].map((weeks) => isoWeekFromUtcDate(new Date(monday.getTime() - weeks * 7 * 86_400_000)));
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] ?? 0 : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

// Readings pair within one source: two sources that round differently would make a rise that never was.
const observationSeries = (row: QuotaObservation): string =>
  [row.vendor, row.machineId, row.accountId ?? '', row.windowMinutes ?? '', row.windowLabel, row.scope, row.source].join('\n');

// Spend and windows of unknown length have no rate. A fetched limit narrower than all models is left out: there is no
// sure way to tell which model ids its name covers.
const hasRate = (row: QuotaObservation, fetchedReadings: boolean): boolean => row.windowLabel !== 'spend' && row.windowMinutes !== null
  && (row.source !== 'claudeUsage' || (fetchedReadings && row.scope === ALL_MODELS_SCOPE));

const seriesOf = (row: QuotaObservation): RatePair['series'] => ({ vendor: row.vendor, machineId: row.machineId, accountId: row.accountId,
  windowLabel: row.windowLabel, windowMinutes: row.windowMinutes ?? 0, scope: row.scope });

const recordSeries = (row: StoreRecord | QuotaObservation): string => row.vendor === 'codex'
  ? [row.vendor, 'account', row.accountId ?? ''].join('\n')
  : [row.vendor, 'machine', row.machineId].join('\n');

const scopedRecordSeries = (base: string, scope: string): string => `${base}\n${scope}`;

// A vendor can give one reset with other milliseconds in each reading.
const sameReset = (first: string, second: string): boolean =>
  first === second || Math.abs(Date.parse(first) - Date.parse(second)) < 60_000;

function makePair(first: QuotaObservation, second: QuotaObservation, timeZone?: string): RatePair {
  const percentDelta = second.usedPercent - first.usedPercent;
  const reason = first.resetsAt === null || second.resetsAt === null ? 'noReset'
    : !sameReset(first.resetsAt, second.resetsAt) ? 'reset' : percentDelta > 0 ? 'usable' : 'noRise';
  return { series: seriesOf(second),
    week: isoWeek(second.observedAt, timeZone), first: { observedAt: first.observedAt, usedPercent: first.usedPercent, resetsAt: first.resetsAt },
    second: { observedAt: second.observedAt, usedPercent: second.usedPercent, resetsAt: second.resetsAt },
    percentDelta, usable: reason === 'usable', reason, tokens: zeroTokens(), subagentTokens: 0,
    cost: { currency: 'USD', microUnits: 0 }, unpriced: false, models: [] };
}

function addRecordToPair(pair: RatePair, record: StoreRecord, models: Set<string>): void {
  if (!pair.usable) return;
  const values = tokensForRecord(record);
  addTokens(pair.tokens, values);
  if (record.parentSessionId) pair.subagentTokens += values.total;
  const priced = priceRecord(record);
  if (!priced.priced) {
    pair.unpriced = true;
    pair.cost = null;
  } else if (pair.cost) {
    pair.cost.microUnits += priced.microUnits ?? 0;
  }
  models.add(record.model ?? 'unknown');
}

const divideTokens = (tokens: TokenTotals, divisor: number): TokenTotals => Object.fromEntries(
  Object.entries(tokens).map(([key, value]) => [key, value / divisor])) as unknown as TokenTotals;

type Source = QuotaObservation['source'];

interface WeeklyAccumulator {
  series: RatePair['series'];
  source: Source;
  seriesRank: number;
  week: string;
  model: string | null;
  usablePairs: number;
  resetPairs: number;
  noRisePairs: number;
  noResetPairs: number;
  percentDelta: number;
  tokens: TokenTotals;
  costMicroUnits: number;
  unpriced: boolean;
  subagentTokens: number;
}

function addPairToWeeks(groups: Map<string, WeeklyAccumulator>, pair: RatePair, source: Source, seriesRank: number): void {
  const models: Array<string | null> = [null, ...(pair.models.length === 1 ? pair.models : [])];
  for (const model of models) {
    const key = `${JSON.stringify(pair.series)}\n${source}\n${pair.week}\n${model ?? ''}`;
    let group = groups.get(key);
    if (!group) {
      group = { series: pair.series, source, seriesRank, week: pair.week, model, usablePairs: 0, resetPairs: 0, noRisePairs: 0, noResetPairs: 0,
        percentDelta: 0, tokens: zeroTokens(), costMicroUnits: 0, unpriced: false, subagentTokens: 0 };
      groups.set(key, group);
    }
    if (pair.reason === 'reset') group.resetPairs += 1;
    if (pair.reason === 'noRise') group.noRisePairs += 1;
    if (pair.reason === 'noReset') group.noResetPairs += 1;
    if (!pair.usable) continue;
    group.usablePairs += 1;
    group.percentDelta += pair.percentDelta;
    addTokens(group.tokens, pair.tokens);
    group.unpriced ||= pair.unpriced;
    group.costMicroUnits += pair.cost?.microUnits ?? 0;
    group.subagentTokens += pair.subagentTokens;
  }
}

const weekKey = (series: RatePair['series'], week: string): string => `${JSON.stringify(series)}\n${week}`;

// The source each week of each series uses: the one with the larger rise, the status line on a tie. It is chosen on the
// rise over all models, and the rows of single models follow it.
export function chooseSources(rises: Iterable<{ series: RatePair['series']; week: string; source: Source; percentDelta: number }>): Map<string, Source> {
  const chosen = new Map<string, { source: Source; percentDelta: number }>();
  for (const { series, week, source, percentDelta } of rises) {
    const key = weekKey(series, week);
    const held = chosen.get(key);
    // Two sums of the same tenths can differ in their last bits, which is a tie.
    const tie = held !== undefined && Math.abs(percentDelta - held.percentDelta) < 1e-9;
    if (!held || (tie ? source === 'statusline' : percentDelta > held.percentDelta)) chosen.set(key, { source, percentDelta });
  }
  return new Map([...chosen].map(([key, { source }]) => [key, source]));
}

const sourcesOf = (groups: Map<string, WeeklyAccumulator>): Map<string, Source> =>
  chooseSources([...groups.values()].filter((group) => group.model === null));

// The first day held of the readings used. A source that no week uses counts only where its series has no week at all.
function firstDayHeld(firsts: Iterable<{ series: RatePair['series']; source: Source; observedAt: string }>, chosen: Map<string, Source>): string | null {
  const used = new Map<string, Set<Source>>();
  for (const [key, source] of chosen) {
    const series = key.slice(0, key.lastIndexOf('\n'));
    used.set(series, (used.get(series) ?? new Set()).add(source));
  }
  let first: string | undefined;
  for (const { series, source, observedAt } of firsts) {
    if (used.get(JSON.stringify(series))?.has(source) === false) continue;
    if (first === undefined || observedAt < first) first = observedAt;
  }
  return first?.slice(0, 10) ?? null;
}

function finishWeeklyRows(groups: Map<string, WeeklyAccumulator>, chosen: Map<string, Source>): WeeklyRate[] {
  return [...groups.values()].filter((group) => chosen.get(weekKey(group.series, group.week)) === group.source).sort((left, right) => left.week.localeCompare(right.week)
    || (left.model ?? '').localeCompare(right.model ?? '') || left.seriesRank - right.seriesRank).map((group) => {
    const costMicroUnits = group.unpriced ? null : group.costMicroUnits;
    return { series: group.series, week: group.week, model: group.model, usablePairs: group.usablePairs,
      resetPairs: group.resetPairs, noRisePairs: group.noRisePairs,
      ...(group.noResetPairs > 0 ? { noResetPairs: group.noResetPairs } : {}), percentDelta: group.percentDelta, tokens: group.tokens,
      tokensPerPercent: group.percentDelta > 0 ? divideTokens(group.tokens, group.percentDelta) : null,
      costMicroUnits, apiEquivalentPerPercent: group.percentDelta > 0 && costMicroUnits !== null
        ? { currency: 'USD' as const, microUnits: Math.round(costMicroUnits / group.percentDelta) } : null,
      unpriced: group.unpriced, subagentShare: group.tokens.total > 0 ? group.subagentTokens / group.tokens.total * 100 : null };
  });
}

interface SourcedPair { pair: RatePair; source: Source }

function weeklyGroups(pairs: SourcedPair[]): Map<string, WeeklyAccumulator> {
  const groups = new Map<string, WeeklyAccumulator>();
  const seriesRanks = new Map<string, number>();
  for (const { pair, source } of pairs) {
    const key = JSON.stringify(pair.series);
    let rank = seriesRanks.get(key);
    if (rank === undefined) {
      rank = seriesRanks.size;
      seriesRanks.set(key, rank);
    }
    addPairToWeeks(groups, pair, source, rank);
  }
  return groups;
}

function summaries(weeks: WeeklyRate[], currentWeek: string): RateSummary[] {
  const series = new Map<string, { series: RatePair['series']; model: string | null }>();
  for (const row of weeks) series.set(`${JSON.stringify(row.series)}\n${row.model ?? ''}`, { series: row.series, model: row.model });
  const previous = priorWeeks(currentWeek);
  return [...series.entries()].map(([key, item]) => {
    const rows = weeks.filter((row) => `${JSON.stringify(row.series)}\n${row.model ?? ''}` === key);
    const complete = rows.filter((row) => previous.includes(row.week) && row.tokensPerPercent);
    const current = rows.find((row) => row.week === currentWeek) ?? null;
    if (complete.length < 2) return { ...item, currentWeek, current, median: null, medianWeeks: complete.map((row) => row.week), trendPercent: null, status: 'not enough data' as const };
    const tokenKeys = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'reasoning', 'total'] as const;
    const tokenMedian = Object.fromEntries(tokenKeys.map((token) => [token, median(complete.map((row) => row.tokensPerPercent?.[token] ?? 0))])) as unknown as TokenTotals;
    const costs = complete.map((row) => row.apiEquivalentPerPercent?.microUnits).filter((value): value is number => value !== undefined);
    const costMedian = costs.length === complete.length ? { currency: 'USD' as const, microUnits: Math.round(median(costs)) } : null;
    const trendPercent = current?.tokensPerPercent && tokenMedian.total !== 0
      ? (current.tokensPerPercent.total - tokenMedian.total) / tokenMedian.total * 100 : null;
    return { ...item, currentWeek, current, median: { tokensPerPercent: tokenMedian, apiEquivalentPerPercent: costMedian },
      medianWeeks: complete.map((row) => row.week), trendPercent,
      status: current?.tokensPerPercent && tokenMedian.total !== 0 ? 'ok' as const : 'not enough data' as const };
  });
}

function compactWeeklyRows(store: Store, options: RateOptions, since: number, until: number,
  timeZone: string | undefined, fetchedReadings: boolean): { weeks: WeeklyRate[]; vendors: string[]; machineIds: string[]; heldFrom: string | null } {
  const weeks = new Map<string, WeeklyAccumulator>();
  interface ActivePair {
    first: QuotaObservation;
    seriesRank: number;
    tokens: TokenTotals;
    subagentTokens: number;
    costMicroUnits: number;
    unpriced: boolean;
    models: Set<string>;
  }
  const activeBySeries = new Map<string, ActivePair>();
  const seriesRanks = new Map<string, number>();
  const firsts: Array<{ series: RatePair['series']; source: Source; observedAt: string }> = [];
  const routes = new Map<string, ActivePair[]>();
  const vendors = new Set<string>();
  const machineIds = new Set<string>();
  const observations = (function* (): IterableIterator<QuotaObservation> {
    for (const row of store.iterateQuotaObservations()) {
      if (!hasRate(row, fetchedReadings) || Date.parse(row.observedAt) > until
        || (options.vendor && row.vendor !== options.vendor) || (options.account && row.accountId !== options.account)
        || (options.machine && row.machineId !== options.machine)) continue;
      yield row;
    }
  })();
  const firstResult = observations.next();
  if (firstResult.done) return { weeks: [], vendors: [], machineIds: [], heldFrom: null };
  const firstObservation = firstResult.value;
  const records = store.iterateRecords({
    since: firstObservation.observedAt,
    until: new Date(until).toISOString(),
    ...(options.vendor ? { vendor: options.vendor } : {}),
    ...(options.account ? { account: options.account } : {}),
    ...(options.machine ? { machine: options.machine } : {}),
    ...(options.model ? { model: options.model } : {}),
  });
  let recordResult = records.next();
  const addRecord = (active: ActivePair, record: StoreRecord): void => {
    const values = tokensForRecord(record);
    addTokens(active.tokens, values);
    if (record.parentSessionId) active.subagentTokens += values.total;
    const priced = priceRecord(record);
    if (!priced.priced) active.unpriced = true;
    else active.costMicroUnits += priced.microUnits ?? 0;
    active.models.add(record.model ?? 'unknown');
  };
  // The sources of one series share its rank, so the order of the rows does not depend on which of them a week uses.
  const startPair = (observation: QuotaObservation): ActivePair => {
    const series = seriesOf(observation);
    firsts.push({ series, source: observation.source, observedAt: observation.observedAt });
    const seriesRank = seriesRanks.get(JSON.stringify(series)) ?? seriesRanks.size;
    seriesRanks.set(JSON.stringify(series), seriesRank);
    return { first: observation, seriesRank, tokens: zeroTokens(), subagentTokens: 0, costMicroUnits: 0, unpriced: false, models: new Set<string>() };
  };
  let observationResult: IteratorResult<QuotaObservation> = firstResult;
  while (!observationResult.done) {
    const observation = observationResult.value;
    const observationAt = Date.parse(observation.observedAt);
    while (!recordResult.done && Date.parse(recordResult.value.at) <= observationAt) {
      const record = recordResult.value;
      const base = recordSeries(record);
      for (const scope of [ALL_MODELS_SCOPE, record.model ?? 'unknown']) {
        for (const active of routes.get(scopedRecordSeries(base, scope)) ?? []) addRecord(active, record);
      }
      recordResult = records.next();
    }
    vendors.add(observation.vendor);
    machineIds.add(observation.machineId);
    const key = observationSeries(observation);
    const active = activeBySeries.get(key);
    if (active) {
      if (observationAt >= since) {
        const pair = makePair(active.first, observation, timeZone);
        if (pair.usable) {
          pair.tokens = active.tokens;
          pair.subagentTokens = active.subagentTokens;
          pair.cost = active.unpriced ? null : { currency: 'USD', microUnits: active.costMicroUnits };
          pair.unpriced = active.unpriced;
          pair.models = [...active.models].sort();
        }
        addPairToWeeks(weeks, pair, observation.source, active.seriesRank);
      }
      active.first = observation;
      active.tokens = zeroTokens();
      active.subagentTokens = 0;
      active.costMicroUnits = 0;
      active.unpriced = false;
      active.models = new Set<string>();
    } else {
      const started = startPair(observation);
      activeBySeries.set(key, started);
      const routeKey = scopedRecordSeries(recordSeries(observation), observation.scope);
      const matching = routes.get(routeKey) ?? [];
      matching.push(started);
      routes.set(routeKey, matching);
    }
    observationResult = observations.next();
  }
  records.return?.();
  const chosen = sourcesOf(weeks);
  return { weeks: finishWeeklyRows(weeks, chosen), vendors: [...vendors].sort(), machineIds: [...machineIds].sort(),
    heldFrom: firstDayHeld(firsts, chosen) };
}

// fetchedReadings false leaves out every reading of `quota --fetch`, as the daily snapshot does.
export function buildRate(store: Store, options: RateOptions, now = new Date(), retainPairs = true, fetchedReadings = true): RateDocument {
  const capturedNow = now.getTime();
  const since = boundary(options.since, false, capturedNow);
  const until = options.until ? boundary(options.until, true, capturedNow) : capturedNow;
  const currentWeek = isoWeek(new Date(until).toISOString(), options.timeZone);
  let pairs: RatePair[] = [];
  let weeks: WeeklyRate[];
  let vendors: string[];
  let machineIds: string[];
  let heldFrom: string | null;
  if (retainPairs) {
    const observations = store.quotaObservations().filter((row) => hasRate(row, fetchedReadings)
      && Date.parse(row.observedAt) <= until && (!options.vendor || row.vendor === options.vendor)
      && (!options.account || row.accountId === options.account) && (!options.machine || row.machineId === options.machine));
    const sourced: SourcedPair[] = [];
    const grouped = new Map<string, QuotaObservation[]>();
    for (const observation of observations) {
      const key = observationSeries(observation); const rows = grouped.get(key) ?? [];
      rows.push(observation); grouped.set(key, rows);
    }
    const observationTimes = observations.map((row) => row.observedAt).sort();
    const recordSince = observationTimes[0];
    const recordUntil = observationTimes.at(-1);
    const routes = new Map<string, Array<{ pairs: Array<{ firstAt: number; secondAt: number; pair: RatePair;
      models: Set<string> }>; index: number }>>();
    for (const rows of grouped.values()) {
      rows.sort((left, right) => left.observedAt.localeCompare(right.observedAt));
      const routePairs: Array<{ firstAt: number; secondAt: number; pair: RatePair; models: Set<string> }> = [];
      for (let index = 1; index < rows.length; index += 1) {
        const first = rows[index - 1]; const second = rows[index];
        if (!first || !second) continue;
        const firstAt = Date.parse(first.observedAt); const secondAt = Date.parse(second.observedAt);
        if (secondAt >= since) {
          const pair = makePair(first, second, options.timeZone);
          const item = { firstAt, secondAt, pair, models: new Set<string>() };
          routePairs.push(item);
          sourced.push({ pair, source: second.source });
        }
      }
      const first = rows[0];
      if (first && routePairs.length > 0) {
        const key = scopedRecordSeries(recordSeries(first), first.scope);
        const matching = routes.get(key) ?? [];
        matching.push({ pairs: routePairs, index: 0 });
        routes.set(key, matching);
      }
    }
    if (recordSince && recordUntil) {
      const records = store.iterateRecords({
        since: recordSince,
        until: recordUntil,
        ...(options.vendor ? { vendor: options.vendor } : {}),
        ...(options.account ? { account: options.account } : {}),
        ...(options.machine ? { machine: options.machine } : {}),
        ...(options.model ? { model: options.model } : {}),
      });
      for (const record of records) {
        const recordAt = Date.parse(record.at);
        const base = recordSeries(record);
        for (const scope of [ALL_MODELS_SCOPE, record.model ?? 'unknown']) {
          for (const route of routes.get(scopedRecordSeries(base, scope)) ?? []) {
            while (route.index < route.pairs.length && recordAt > (route.pairs[route.index]?.secondAt ?? 0)) route.index += 1;
            const item = route.pairs[route.index];
            if (item && recordAt > item.firstAt && recordAt <= item.secondAt) addRecordToPair(item.pair, record, item.models);
          }
        }
      }
    }
    for (const matching of routes.values()) {
      for (const route of matching) {
        for (const item of route.pairs) item.pair.models = [...item.models].sort();
      }
    }
    const groups = weeklyGroups(sourced);
    const chosen = sourcesOf(groups);
    weeks = finishWeeklyRows(groups, chosen);
    pairs = sourced.filter(({ pair, source }) => chosen.get(weekKey(pair.series, pair.week)) === source).map(({ pair }) => pair);
    vendors = [...new Set(observations.map((row) => row.vendor))].sort();
    machineIds = [...new Set(observations.map((row) => row.machineId))].sort();
    heldFrom = firstDayHeld([...grouped.values()].flatMap(([first]) => first
      ? [{ series: seriesOf(first), source: first.source, observedAt: first.observedAt }] : []), chosen);
  } else {
    const compact = compactWeeklyRows(store, options, since, until, options.timeZone, fetchedReadings);
    weeks = compact.weeks;
    vendors = compact.vendors;
    machineIds = compact.machineIds;
    heldFrom = compact.heldFrom;
  }
  weeks = weeks.filter((row) => !options.model || row.model === options.model);
  const resultSummaries = summaries(weeks, currentWeek);
  const receiptId = `r-${hashValue(JSON.stringify({ options, pairs, summaries: resultSummaries })).slice(0, 24)}`;
  const unknownEventTypes = new Set(store.rawEventAggregates()
    .filter((event) => isUnknownEvent(event.vendor, event.eventKind)).map((event) => event.eventKind)).size;
  return { schema: 'aiplanaudit.rate.v1', generatedAt: now.toISOString(), currentWeek, pairs, weeks, summaries: resultSummaries,
    receiptId, coverage: { vendors, machineIds, localMachineId: store.machineId,
      heldFrom,
      unknownEventTypes,
      priceSnapshotId: priceSnapshot.snapshotId, priceSnapshotDate: priceSnapshot.retrievedAt,
      includesUnpriced: weeks.some((row) => row.unpriced), pairingNote: "Claude pairs use this machine's records only" } };
}

export const rateInternals = { isoWeek, priorWeeks, median };
