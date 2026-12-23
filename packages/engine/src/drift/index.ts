import type { Coverage } from '../report.js';
import { hashValue, type Store } from '../store/index.js';
import { buildRate, type RateDocument, type RateOptions, type RateSummary } from '../rate/index.js';

// Provisional until dogfood data supports calibrated thresholds.
export const DRIFT_THRESHOLDS = { trendPercent: 20, shareShiftPoints: 10 } as const;

export interface DriftRow {
  series: RateSummary['series']; currentWeek: string; trendPercent: number | null; flagged: boolean;
  cause: 'modelMix' | 'subagentShare' | 'unexplained' | 'not enough data'; chatShare: 'not measured';
  modelMixShiftPoints: number; subagentShareShiftPoints: number; status: RateSummary['status'];
}

export interface DriftDocument {
  schema: 'aiplanaudit.drift.v1'; generatedAt: string; coverage: Coverage; receiptId: string | null; rows: DriftRow[];
}

export function buildDrift(store: Store, options: RateOptions, now = new Date()): DriftDocument {
  const rate = buildRate(store, options, now);
  return buildDriftFromRate(rate, options, now);
}

export function buildDriftFromRate(rate: RateDocument, options: RateOptions, now = new Date()): DriftDocument {
  const rows = rate.summaries.filter((summary) => options.model ? summary.model === options.model : summary.model === null).map((summary): DriftRow => {
    if (summary.status !== 'ok' || summary.trendPercent === null) return { series: summary.series, currentWeek: summary.currentWeek,
      trendPercent: null, flagged: false, cause: 'not enough data', chatShare: 'not measured', modelMixShiftPoints: 0,
      subagentShareShiftPoints: 0, status: summary.status };
    const currentModels = rate.weeks.filter((week) => week.week === summary.currentWeek && week.model !== null
      && JSON.stringify(week.series) === JSON.stringify(summary.series));
    const baselineModels = rate.weeks.filter((week) => summary.medianWeeks.includes(week.week) && week.model !== null
      && JSON.stringify(week.series) === JSON.stringify(summary.series));
    // A week with usage that has no price has no cost to share out, so every share is then one of tokens.
    const anyUnpriced = [...currentModels, ...baselineModels].some((row) => row.unpriced);
    const weight = (row: (typeof currentModels)[number]): number => anyUnpriced ? row.tokens.total : row.costMicroUnits ?? 0;
    const share = (rowsForShare: typeof currentModels, model: string): number => {
      const total = rowsForShare.reduce((sum, row) => sum + weight(row), 0);
      const modelTotal = rowsForShare.filter((row) => row.model === model).reduce((sum, row) => sum + weight(row), 0);
      return total === 0 ? 0 : modelTotal / total * 100;
    };
    const models = [...new Set([...currentModels, ...baselineModels].map((row) => row.model).filter((model): model is string => model !== null))];
    const modelMixShiftPoints = models.reduce((largest, model) => Math.max(largest, Math.abs(share(currentModels, model) - share(baselineModels, model))), 0);
    const currentSubagent = summary.current?.subagentShare ?? 0;
    const baselineSubagent = rate.weeks.filter((week) => summary.medianWeeks.includes(week.week) && week.model === null
      && JSON.stringify(week.series) === JSON.stringify(summary.series)).map((week) => week.subagentShare ?? 0);
    const baseline = baselineSubagent.length ? baselineSubagent.reduce((sum, value) => sum + value, 0) / baselineSubagent.length : 0;
    const subagentShareShiftPoints = Math.abs(currentSubagent - baseline);
    const flagged = Math.abs(summary.trendPercent) >= DRIFT_THRESHOLDS.trendPercent;
    const modelQualifies = modelMixShiftPoints >= DRIFT_THRESHOLDS.shareShiftPoints;
    const subagentQualifies = subagentShareShiftPoints >= DRIFT_THRESHOLDS.shareShiftPoints;
    const cause = !flagged ? 'unexplained'
      : modelQualifies && (!subagentQualifies || modelMixShiftPoints >= subagentShareShiftPoints) ? 'modelMix'
      : subagentQualifies ? 'subagentShare' : 'unexplained';
    return { series: summary.series, currentWeek: summary.currentWeek, trendPercent: summary.trendPercent, flagged, cause,
      chatShare: 'not measured', modelMixShiftPoints, subagentShareShiftPoints, status: summary.status };
  });
  return { schema: 'aiplanaudit.drift.v1', generatedAt: now.toISOString(), coverage: rate.coverage,
    receiptId: `r-${hashValue(JSON.stringify({ options, rows })).slice(0, 24)}`, rows };
}
