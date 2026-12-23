import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Clock } from '../clock.js';
import { systemClock } from '../clock.js';
import { resolveOwnFolders } from '../platform/index.js';
import { priceRecord, priceSnapshot } from '../prices/index.js';
import { buildRate } from '../rate/index.js';
import { localDay, openStore, type Store, type StoreRecord } from '../store/index.js';

export const TELEMETRY_SEND_ENABLED = true;
export const TELEMETRY_ENDPOINT = 'https://aiplanaudit.app/api/v1/aggregate';
export const TELEMETRY_TEST_BASE_URL_VARIABLE = 'AIPLANAUDIT_TEST_TELEMETRY_BASE_URL';
// The queue keeps at most this many snapshots, none dated more than TELEMETRY_QUEUE_MAX_AGE_DAYS before today in UTC,
// the oldest day the aggregate service accepts.
export const TELEMETRY_QUEUE_MAX_SNAPSHOTS = 31;
export const TELEMETRY_QUEUE_MAX_AGE_DAYS = 30;
// One wall-clock budget for a whole send, across the backlog.
export const TELEMETRY_SEND_BUDGET_MS = 2_000;

export const telemetryFields = [
  { key: 'schema', description: 'payload schema identifier' },
  { key: 'installId', description: 'random resettable installation identifier' },
  { key: 'calendarDay', description: 'snapshot UTC calendar date with no time' },
  { key: 'cliVersion', description: 'AI Plan Audit CLI version' },
  { key: 'osFamily', description: 'operating system family' },
  { key: 'vendorsPresent', description: 'vendors represented in the local store' },
  { key: 'models', description: 'vendor and model token and API-equivalent USD buckets' },
  { key: 'quotaExchangeRateBuckets', description: 'reported quota exchange-rate token buckets' },
  { key: 'daysHistoryHeld', description: 'inclusive UTC calendar-day span held' },
] as const;

export type TokenBucket = '<10k' | '10k-100k' | '100k-1m' | '1m-10m' | '10m+';
export type UsdBucket = '<1' | '1-10' | '10-50' | '50-200' | '200-1k' | '1k+';

export interface TelemetryModelBucket {
  vendor: string;
  model: string;
  tokenBucket: TokenBucket;
  apiUsdBucket: UsdBucket | null;
}

export interface TelemetryQuotaBucket {
  vendor: string;
  windowLabel: string;
  model: string | null;
  tokensPerPercentBucket: TokenBucket;
}

export interface TelemetryPayload {
  schema: 'aiplanaudit.telemetry.v1';
  installId: string;
  calendarDay: string;
  cliVersion: string;
  osFamily: string;
  vendorsPresent: string[];
  models: TelemetryModelBucket[];
  quotaExchangeRateBuckets: TelemetryQuotaBucket[];
  daysHistoryHeld: number;
}

export interface TelemetryQueue {
  schema: 'aiplanaudit.telemetry-queue.v1';
  snapshots: Array<{ calendarDay: string; payload: TelemetryPayload }>;
}

export interface TelemetryChoice {
  schema: 'aiplanaudit.telemetry-choice.v1';
  enabled: boolean;
}

const telemetryPayloadKeys = telemetryFields.map((field) => field.key);
const telemetryModelKeys = ['vendor', 'model', 'tokenBucket', 'apiUsdBucket'];
const telemetryQuotaKeys = ['vendor', 'windowLabel', 'model', 'tokensPerPercentBucket'];
const tokenBuckets: TokenBucket[] = ['<10k', '10k-100k', '100k-1m', '1m-10m', '10m+'];
const usdBuckets: UsdBucket[] = ['<1', '1-10', '10-50', '50-200', '200-1k', '1k+'];
const knownTelemetryModels = new Set(priceSnapshot.rows.map((row) => row.model));
const plainModelName = /^[a-z0-9.-]{1,64}$/;
const otherTelemetryModel = 'other';

const emptyQueue = (): TelemetryQueue => ({ schema: 'aiplanaudit.telemetry-queue.v1', snapshots: [] });
const defaultChoice = (): TelemetryChoice => ({ schema: 'aiplanaudit.telemetry-choice.v1', enabled: true });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isTokenBucket(value: unknown): value is TokenBucket {
  return typeof value === 'string' && tokenBuckets.includes(value as TokenBucket);
}

function isUsdBucket(value: unknown): value is UsdBucket {
  return typeof value === 'string' && usdBuckets.includes(value as UsdBucket);
}

function isTelemetryModelBucket(value: unknown): value is TelemetryModelBucket {
  return isObject(value) && hasExactKeys(value, telemetryModelKeys)
    && typeof value.vendor === 'string' && typeof value.model === 'string'
    && isTokenBucket(value.tokenBucket) && (value.apiUsdBucket === null || isUsdBucket(value.apiUsdBucket));
}

function isTelemetryQuotaBucket(value: unknown): value is TelemetryQuotaBucket {
  return isObject(value) && hasExactKeys(value, telemetryQuotaKeys)
    && typeof value.vendor === 'string' && typeof value.windowLabel === 'string'
    && (value.model === null || typeof value.model === 'string') && isTokenBucket(value.tokensPerPercentBucket);
}

export function isTelemetryPayload(value: unknown): value is TelemetryPayload {
  return isObject(value) && hasExactKeys(value, telemetryPayloadKeys)
    && value.schema === 'aiplanaudit.telemetry.v1'
    && typeof value.installId === 'string' && typeof value.calendarDay === 'string'
    && typeof value.cliVersion === 'string' && typeof value.osFamily === 'string'
    && Array.isArray(value.vendorsPresent) && value.vendorsPresent.every((vendor) => typeof vendor === 'string')
    && Array.isArray(value.models) && value.models.every(isTelemetryModelBucket)
    && Array.isArray(value.quotaExchangeRateBuckets) && value.quotaExchangeRateBuckets.every(isTelemetryQuotaBucket)
    && Number.isInteger(value.daysHistoryHeld) && (value.daysHistoryHeld as number) >= 0;
}

export function tokenBucket(value: number): TokenBucket {
  if (value < 10_000) return '<10k';
  if (value < 100_000) return '10k-100k';
  if (value < 1_000_000) return '100k-1m';
  if (value < 10_000_000) return '1m-10m';
  return '10m+';
}

export const exchangeRateBucket = tokenBucket;

export function usdBucket(microUnits: number): UsdBucket {
  if (microUnits < 1_000_000) return '<1';
  if (microUnits < 10_000_000) return '1-10';
  if (microUnits < 50_000_000) return '10-50';
  if (microUnits < 200_000_000) return '50-200';
  if (microUnits < 1_000_000_000) return '200-1k';
  return '1k+';
}

// Reasoning tokens stand inside the output tokens, so they are not added.
function totalTokens(record: StoreRecord): number {
  return record.inputTokens + record.outputTokens + record.cacheReadTokens
    + record.cacheWrite5mTokens + record.cacheWrite1hTokens;
}

function telemetryModel(model: string): string {
  return knownTelemetryModels.has(model) || plainModelName.test(model) ? model : otherTelemetryModel;
}

function recordSummary(records: Iterable<StoreRecord>, timeZone?: string): {
  vendorsPresent: string[];
  models: TelemetryModelBucket[];
  daysHistoryHeld: number;
} {
  const groups = new Map<string, { vendor: string; model: string; tokens: number; cost: number; unpriced: boolean }>();
  const vendors = new Set<string>();
  let firstDay: string | null = null;
  let lastDay: string | null = null;
  for (const record of records) {
    vendors.add(record.vendor);
    const model = telemetryModel(record.model ?? 'unknown');
    const key = `${record.vendor}\u0000${model}`;
    const group = groups.get(key) ?? { vendor: record.vendor, model, tokens: 0, cost: 0, unpriced: false };
    group.tokens += totalTokens(record);
    const priced = priceRecord(record);
    if (!priced.priced) group.unpriced = true; else group.cost += priced.microUnits ?? 0;
    groups.set(key, group);
    const day = localDay(record.at, timeZone);
    if (firstDay === null || day < firstDay) firstDay = day;
    if (lastDay === null || day > lastDay) lastDay = day;
  }
  const models = [...groups.values()]
    .sort((left, right) => left.vendor.localeCompare(right.vendor) || left.model.localeCompare(right.model))
    .map((group) => ({ vendor: group.vendor, model: group.model, tokenBucket: tokenBucket(group.tokens),
      apiUsdBucket: group.unpriced ? null : usdBucket(group.cost) }));
  const daysHistoryHeld = firstDay === null || lastDay === null ? 0
    : Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / 86_400_000) + 1;
  return { vendorsPresent: [...vendors].sort(), models, daysHistoryHeld };
}

function quotaBuckets(store: Store, clock: Clock, timeZone?: string): TelemetryQuotaBucket[] {
  // Readings of `quota --fetch` never leave the machine, in no figure made from them either.
  const rate = buildRate(store, { ...(timeZone ? { timeZone } : {}) }, new Date(clock.now()), true, false);
  const rows: TelemetryQuotaBucket[] = [];
  const otherGroups = new Map<string, { vendor: string; windowLabel: string; tokensPerPercent: number }>();
  for (const summary of rate.summaries) {
    if (summary.median === null) continue;
    const model = summary.model === null ? null : telemetryModel(summary.model);
    if (model !== otherTelemetryModel) {
      rows.push({ vendor: summary.series.vendor, windowLabel: summary.series.windowLabel, model,
        tokensPerPercentBucket: exchangeRateBucket(summary.median.tokensPerPercent.total) });
      continue;
    }
    const key = `${summary.series.vendor}\u0000${summary.series.windowLabel}`;
    const group = otherGroups.get(key) ?? {
      vendor: summary.series.vendor, windowLabel: summary.series.windowLabel, tokensPerPercent: 0,
    };
    group.tokensPerPercent += summary.median.tokensPerPercent.total;
    otherGroups.set(key, group);
  }
  for (const group of otherGroups.values()) rows.push({ vendor: group.vendor, windowLabel: group.windowLabel,
    model: otherTelemetryModel, tokensPerPercentBucket: exchangeRateBucket(group.tokensPerPercent) });
  return rows.sort((left, right) => left.vendor.localeCompare(right.vendor)
    || left.windowLabel.localeCompare(right.windowLabel) || (left.model ?? '').localeCompare(right.model ?? ''));
}

export function buildTelemetryPayload(store: Store, options: {
  cliVersion: string;
  osFamily?: string;
  clock?: Clock;
  timeZone?: string;
}): TelemetryPayload {
  const clock = options.clock ?? systemClock;
  const records = recordSummary(store.iterateRecords({}), options.timeZone);
  const installId = store.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'installId'")?.value;
  if (!installId) throw new Error('telemetry install id is missing');
  return {
    schema: 'aiplanaudit.telemetry.v1',
    installId,
    calendarDay: telemetryCalendarDay(clock, options.timeZone),
    cliVersion: options.cliVersion,
    osFamily: options.osFamily ?? os.platform(),
    vendorsPresent: records.vendorsPresent,
    models: records.models,
    quotaExchangeRateBuckets: quotaBuckets(store, clock, options.timeZone),
    daysHistoryHeld: records.daysHistoryHeld,
  };
}

function ownFile(storeOverride: string | undefined, name: string): string {
  return path.join(resolveOwnFolders(storeOverride).data, name);
}

const queueFile = (storeOverride?: string): string => ownFile(storeOverride, 'telemetry-queue.json');
const choiceFile = (storeOverride?: string): string => ownFile(storeOverride, 'telemetry-choice.json');

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJsonAtomically(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function ensureInstallId(storeOverride?: string): Promise<string> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}) });
  try {
    const found = store.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'installId'")?.value;
    if (found) return found;
    const installId = randomUUID();
    store.database.run("INSERT INTO meta(key, value) VALUES ('installId', ?)", [installId]);
    return installId;
  } finally { await store.close(); }
}

export async function resetInstallId(storeOverride?: string): Promise<string> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}) });
  try {
    const installId = randomUUID();
    store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('installId', ?)", [installId]);
    return installId;
  } finally { await store.close(); }
}

export function capTelemetrySnapshots<T extends { calendarDay: string }>(snapshots: T[], now = Date.now()): T[] {
  const oldest = new Date(now - TELEMETRY_QUEUE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return snapshots.filter((snapshot) => snapshot.calendarDay >= oldest)
    .sort((left, right) => left.calendarDay.localeCompare(right.calendarDay))
    .slice(-TELEMETRY_QUEUE_MAX_SNAPSHOTS);
}

export async function readTelemetryQueue(storeOverride?: string, now = Date.now()): Promise<TelemetryQueue> {
  const queue = await readJson(queueFile(storeOverride), emptyQueue());
  if (queue.schema !== 'aiplanaudit.telemetry-queue.v1' || !Array.isArray(queue.snapshots)) throw new Error('telemetry queue has an unsupported shape');
  return { ...queue, snapshots: capTelemetrySnapshots(queue.snapshots, now) };
}

export function telemetryCalendarDay(clock: Clock = systemClock, timeZone?: string): string {
  return localDay(new Date(clock.now()).toISOString(), timeZone ?? 'UTC');
}

export async function queueTelemetrySnapshot(
  storeOverride: string | undefined,
  payload: TelemetryPayload,
  calendarDay = telemetryCalendarDay(),
  now = Date.now(),
): Promise<boolean> {
  const queue = await readTelemetryQueue(storeOverride, now);
  if (queue.snapshots.some((item) => item.calendarDay === calendarDay)) return false;
  if (!(await readTelemetryChoice(storeOverride)).enabled) return false;
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let installId: string | undefined;
  try { installId = store.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'installId'")?.value; }
  finally { await store.close(); }
  if (installId !== payload.installId) return false;
  queue.snapshots = capTelemetrySnapshots([...queue.snapshots, { calendarDay, payload }], now);
  await writeJsonAtomically(queueFile(storeOverride), queue);
  return queue.snapshots.some((item) => item.calendarDay === calendarDay);
}

export async function clearTelemetryQueue(storeOverride?: string): Promise<void> {
  await unlink(queueFile(storeOverride)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function readTelemetryChoice(storeOverride?: string): Promise<TelemetryChoice> {
  const choice = await readJson(choiceFile(storeOverride), defaultChoice());
  if (choice.schema !== 'aiplanaudit.telemetry-choice.v1' || typeof choice.enabled !== 'boolean') {
    throw new Error('telemetry choice has an unsupported shape');
  }
  return choice;
}

export async function setTelemetryChoice(storeOverride: string | undefined, enabled: boolean): Promise<void> {
  const choice: TelemetryChoice = { schema: 'aiplanaudit.telemetry-choice.v1', enabled };
  await writeJsonAtomically(choiceFile(storeOverride), choice);
}

const telemetryOnValues = ['', 'on', '1', 'true', 'yes'];
const telemetryOffValues = ['off', '0', 'false', 'no'];

// DO_NOT_TRACK set to anything but empty, 0 or false is an opt-out. AIPLANAUDIT_TELEMETRY set to anything but empty,
// on, 1, true or yes is an opt-out, an unrecognised value included. Values are compared in any case, untrimmed.
export function environmentOptOut(environment: NodeJS.ProcessEnv = process.env): 'DO_NOT_TRACK=1' | 'AIPLANAUDIT_TELEMETRY=off' | null {
  const doNotTrack = environment.DO_NOT_TRACK?.toLowerCase();
  if (doNotTrack !== undefined && !['', '0', 'false'].includes(doNotTrack)) return 'DO_NOT_TRACK=1';
  const telemetry = environment.AIPLANAUDIT_TELEMETRY?.toLowerCase();
  if (telemetry !== undefined && !telemetryOnValues.includes(telemetry)) return 'AIPLANAUDIT_TELEMETRY=off';
  return null;
}

// Whether a value of AIPLANAUDIT_TELEMETRY that is no known word is what stops sending in this run.
export function telemetryValueUnknown(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environmentOptOut(environment) === 'AIPLANAUDIT_TELEMETRY=off'
    && !telemetryOffValues.includes(environment.AIPLANAUDIT_TELEMETRY?.toLowerCase() ?? '');
}

function endpoint(environment: NodeJS.ProcessEnv): string {
  const override = environment[TELEMETRY_TEST_BASE_URL_VARIABLE];
  if (!override) return TELEMETRY_ENDPOINT;
  const parsed = new URL(override);
  if (parsed.protocol !== 'http:'
    || !['127.0.0.1', '[::1]'].includes(parsed.hostname)
    || parsed.username !== ''
    || parsed.password !== '') {
    throw new Error('telemetry test endpoint must use a loopback address');
  }
  return new URL('/api/v1/aggregate', parsed).toString();
}

// The store's install id as it stands now, read without creating one; telemetry off replaces it.
async function readInstallId(storeOverride?: string): Promise<string | undefined> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  try { return store.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'installId'")?.value; }
  finally { await store.close(); }
}

export async function sendTelemetryQueue(options: {
  storeOverride?: string;
  enabled?: boolean;
  environment?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{ sent: number; attempted: number }> {
  const enabled = options.enabled ?? TELEMETRY_SEND_ENABLED;
  if (!enabled) return { sent: 0, attempted: 0 };
  const environment = options.environment ?? process.env;
  const target = endpoint(environment);
  if (environmentOptOut(environment)) {
    await setTelemetryChoice(options.storeOverride, false);
    return { sent: 0, attempted: 0 };
  }
  if (!(await readTelemetryChoice(options.storeOverride)).enabled) return { sent: 0, attempted: 0 };
  const installId = await readInstallId(options.storeOverride);
  const queue = await readTelemetryQueue(options.storeOverride);
  let sent = 0;
  let attempted = 0;
  const remaining: TelemetryQueue['snapshots'] = [];
  const deadline = performance.now() + TELEMETRY_SEND_BUDGET_MS;
  for (const [index, snapshot] of queue.snapshots.entries()) {
    const left = deadline - performance.now();
    if (left <= 0) { remaining.push(...queue.snapshots.slice(index)); break; }
    const payload = { ...snapshot.payload, calendarDay: snapshot.calendarDay };
    if (!isTelemetryPayload(payload)) continue;
    // telemetry off in another process while this run is under way: start no further request and leave the queue as off left it.
    if (!(await readTelemetryChoice(options.storeOverride)).enabled) return { sent, attempted };
    // telemetry off and then on while this run is under way: a snapshot under the install id off replaced is neither sent nor kept.
    if (payload.installId !== await readInstallId(options.storeOverride)) continue;
    attempted += 1;
    try {
      const response = await (options.fetchImpl ?? fetch)(target, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.ceil(left)),
      });
      // 400 and 413 refuse the snapshot for good; any other failure keeps it for a later day.
      if (response.ok) sent += 1; else if (response.status !== 400 && response.status !== 413) remaining.push(snapshot);
    } catch { remaining.push(snapshot); }
  }
  if (!(await readTelemetryChoice(options.storeOverride)).enabled) return { sent, attempted };
  // off replaced the install id while this run was under way, so the queue file is no longer the one read above: leave it as off and on left it.
  if (await readInstallId(options.storeOverride) !== installId) return { sent, attempted };
  if (remaining.length === 0) await clearTelemetryQueue(options.storeOverride);
  else await writeJsonAtomically(queueFile(options.storeOverride), { ...queue, snapshots: remaining });
  return { sent, attempted };
}

// The CLI's first-run notice marker in the product's own data folder.
export async function firstRunNoticeShown(storeOverride?: string): Promise<boolean> {
  try {
    await access(ownFile(storeOverride, '.first-run-notice'));
    return true;
  } catch { return false; }
}

export async function maybeSendDailyTelemetry(options: {
  storeOverride?: string;
  cliVersion: string;
  enabled?: boolean;
  environment?: NodeJS.ProcessEnv;
  clock?: Clock;
  // Whether the first-run notice had been shown before this run; read from the marker when not given.
  noticeShownBefore?: boolean;
}): Promise<{ queued: boolean; sent: number; attempted: number }> {
  if (!(options.enabled ?? TELEMETRY_SEND_ENABLED)) return { queued: false, sent: 0, attempted: 0 };
  const environment = options.environment ?? process.env;
  if (environmentOptOut(environment)) {
    await setTelemetryChoice(options.storeOverride, false);
    return { queued: false, sent: 0, attempted: 0 };
  }
  if (!(await readTelemetryChoice(options.storeOverride)).enabled) return { queued: false, sent: 0, attempted: 0 };
  if (!(options.noticeShownBefore ?? await firstRunNoticeShown(options.storeOverride))) return { queued: false, sent: 0, attempted: 0 };
  await ensureInstallId(options.storeOverride);
  const clock = options.clock ?? systemClock;
  const calendarDay = telemetryCalendarDay(clock, 'UTC');
  const store = await openStore({ ...(options.storeOverride ? { storeOverride: options.storeOverride } : {}) });
  let payload: TelemetryPayload;
  try {
    const claimed = store.database.run(`INSERT INTO meta(key, value) VALUES ('telemetryOrdinaryVerbDay', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`, [calendarDay]).changes > 0;
    if (!claimed) return { queued: false, sent: 0, attempted: 0 };
    payload = buildTelemetryPayload(store, { cliVersion: options.cliVersion, clock, timeZone: 'UTC' });
  } finally { await store.close(); }
  const queued = await queueTelemetrySnapshot(options.storeOverride, payload, calendarDay);
  const sent = await sendTelemetryQueue({ ...(options.storeOverride ? { storeOverride: options.storeOverride } : {}),
    enabled: true, environment });
  return { queued, ...sent };
}
