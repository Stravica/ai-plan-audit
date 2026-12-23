import { hashValue, type QuotaObservation, type Store } from '../store/index.js';

export const ALL_MODELS_SCOPE = 'all-models';

export function windowLabel(minutes: number): string {
  if (minutes === 0) return '0m';
  if (minutes === 300) return '5h';
  if (minutes === 10_080) return '7d';
  if (minutes === 43_200) return '30d';
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export function quotaObservationId(input: Omit<QuotaObservation, 'quotaObservationId'>): string {
  const key = [input.vendor, input.machineId, input.accountId ?? '', input.windowMinutes ?? '', input.windowLabel,
    input.scope, input.source, input.observedAt, String(input.usedPercent), input.resetsAt ?? ''].join('\n');
  return `q-${hashValue(key).slice(0, 32)}`;
}

export function makeQuotaObservation(input: Omit<QuotaObservation, 'quotaObservationId'>): QuotaObservation {
  // Every reading has the field, as every row of the table has: null where the source gives no such word.
  return { quotaObservationId: quotaObservationId(input), ...input, severity: input.severity ?? null };
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const utcFromEpoch = (value: unknown): string | null => typeof value === 'number' && Number.isFinite(value)
  ? new Date(value * 1_000).toISOString() : null;

export function codexQuotaObservations(event: unknown, context: {
  machineId: string;
  accountId: string | null;
  model?: string | null;
}): QuotaObservation[] {
  const value = object(event);
  const payload = object(value?.payload);
  if (payload?.type !== 'token_count') return [];
  const rates = object(payload.rate_limits);
  const observed = typeof value?.timestamp === 'string' && !Number.isNaN(Date.parse(value.timestamp))
    ? new Date(value.timestamp).toISOString() : undefined;
  if (!rates || !observed) return [];
  const rows: QuotaObservation[] = [];
  for (const name of ['primary', 'secondary']) {
    const block = object(rates[name]);
    if (!block || typeof block.used_percent !== 'number' || !Number.isFinite(block.used_percent)
      || typeof block.window_minutes !== 'number' || !Number.isFinite(block.window_minutes)) continue;
    const minutes = block.window_minutes;
    rows.push(makeQuotaObservation({
      vendor: 'codex', machineId: context.machineId, accountId: context.accountId,
      windowLabel: windowLabel(minutes), windowMinutes: minutes, usedPercent: block.used_percent,
      resetsAt: utcFromEpoch(block.resets_at), observedAt: observed, scope: context.model ?? ALL_MODELS_SCOPE, source: 'rollout',
    }));
  }
  return rows;
}

export function statuslineQuotaObservations(input: unknown, machineId: string, capturedAt: Date): QuotaObservation[] {
  const rates = object(object(input)?.rate_limits);
  if (!rates) return [];
  const observedAt = capturedAt.toISOString();
  const rows: QuotaObservation[] = [];
  const add = (key: string, label: string, minutes: number | null): void => {
    const block = object(rates[key]);
    if (!block || typeof block.used_percentage !== 'number' || !Number.isFinite(block.used_percentage)) return;
    rows.push(makeQuotaObservation({
      vendor: 'claude', machineId, accountId: null, windowLabel: label, windowMinutes: minutes,
      usedPercent: block.used_percentage, resetsAt: utcFromEpoch(block.resets_at), observedAt,
      scope: ALL_MODELS_SCOPE, source: 'statusline',
    }));
  };
  add('five_hour', '5h', 300);
  add('seven_day', '7d', 10_080);
  add('spend_limit', 'spend', null);
  return rows;
}

export function captureStatusline(store: Store, input: unknown, capturedAt = new Date()): number {
  let added = 0;
  for (const observation of statuslineQuotaObservations(input, store.machineId, capturedAt)) {
    if (store.insertQuotaObservation(observation)) added += 1;
  }
  return added;
}
