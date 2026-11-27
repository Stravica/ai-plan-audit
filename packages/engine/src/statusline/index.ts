import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { resolveOwnFolders } from '../platform/index.js';
import { captureStatusline } from '../quota/index.js';
import { availableNativeDriver } from '../store/database.js';
import { acquireStoreLock, openStore } from '../store/index.js';

export const STATUSLINE_INSTALL_FILE = 'statusline-install.json';
export const STATUSLINE_COUNTERS_FILE = 'statusline-capture-failures.json';
export const HOOK_LOCK_WAIT_MS = 25;
export const HOOK_BUDGET_MS = 200;
// At most this many capture-failure event files are kept; a failing tick that reaches it folds them into the counters file.
export const CAPTURE_EVENT_CAP = 50;

export interface StatuslineInstallRecord {
  schema: 'aiplanaudit.statusline-install.v1';
  state?: 'pending' | 'committed';
  operation?: 'install' | 'remove';
  resolvedSettingsPath?: string;
  settingsPathHash: string;
  fileExisted: boolean;
  previousStatusLine: string | null;
  installedStatusLine: string;
  afterHash: string;
  beforeHash?: string | null;
  restoreHash?: string | null;
  previousCommand: string | null;
  hookCommand: string;
}

export type CaptureFailureKind = 'missingInstallRecord' | 'badJson' | 'missingRateLimits' | 'storeLocked' | 'storeUnreadable' | 'budgetExceeded' | 'nativeDriverUnavailable';

export interface CaptureCounterHooks {
  afterRead?: () => void | Promise<void>;
}

export interface CaptureStatuslineDependencies {
  availableDriver: typeof availableNativeDriver;
  now: () => number;
  openStore: typeof openStore;
}

export function installRecordPath(storeOverride?: string): string {
  return path.join(resolveOwnFolders(storeOverride).data, STATUSLINE_INSTALL_FILE);
}

export function captureCountersPath(storeOverride?: string): string {
  return path.join(resolveOwnFolders(storeOverride).data, STATUSLINE_COUNTERS_FILE);
}

export async function readInstallRecord(storeOverride?: string): Promise<StatuslineInstallRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(installRecordPath(storeOverride), 'utf8')) as StatuslineInstallRecord;
    return value.schema === 'aiplanaudit.statusline-install.v1'
      ? { ...value, state: value.state ?? 'committed', operation: value.operation ?? 'install' }
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function countCaptureFailure(storeOverride: string | undefined, kind: CaptureFailureKind,
  hooks?: CaptureCounterHooks): Promise<void> {
  const file = captureCountersPath(storeOverride);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const base = await readCaptureFailureBase(file);
  if (!base.valid) await open(file, 'w', 0o600).then(async (handle) => {
    try { await handle.writeFile('{}'); await handle.sync(); } finally { await handle.close(); }
  });
  await hooks?.afterRead?.();
  const event = `${file}.${Date.now()}-${randomUUID()}.event`;
  const handle = await open(event, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify({ kind })); await handle.sync(); }
  finally { await handle.close(); }
  if ((await captureEventNames(file)).length >= CAPTURE_EVENT_CAP) await foldCaptureFailures(file).catch(() => undefined);
}

interface PendingFold {
  counts: Record<string, number>;
  events: string[];
}

const foldPath = (file: string): string => `${file}.fold`;

async function captureEventNames(file: string): Promise<string[]> {
  const prefix = `${path.basename(file)}.`;
  try {
    return (await readdir(path.dirname(file))).filter((entry) => entry.startsWith(prefix) && entry.endsWith('.event'));
  } catch {
    return [];
  }
}

async function readEventKind(file: string, name: string): Promise<string | undefined> {
  try {
    const event = JSON.parse(await readFile(path.join(path.dirname(file), name), 'utf8')) as { kind?: unknown };
    return typeof event.kind === 'string' && event.kind.length > 0 ? event.kind : undefined;
  } catch {
    return undefined;
  }
}

async function readPendingFold(file: string): Promise<PendingFold | undefined> {
  try {
    const value = JSON.parse(await readFile(foldPath(file), 'utf8')) as Partial<PendingFold>;
    if (!validCaptureFailures(value.counts) || !Array.isArray(value.events)
      || !value.events.every((name) => typeof name === 'string')) return undefined;
    return { counts: value.counts, events: value.events };
  } catch {
    return undefined;
  }
}

async function writePrivateFile(target: string, text: string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  try { await rename(temporary, target); } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function finishFold(file: string, pending: PendingFold): Promise<void> {
  const prefix = `${path.basename(file)}.`;
  for (const name of pending.events) {
    if (!name.startsWith(prefix) || !name.endsWith('.event') || name.includes('/') || name.includes('\\')) continue;
    await unlink(path.join(path.dirname(file), name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  await writePrivateFile(file, JSON.stringify(pending.counts));
  await unlink(foldPath(file));
}

// Folds the complete event files into the counters file, under the store lock, in steps that keep the counts
// exact if the process stops at any point: the pending fold file names the folded events and their new total,
// and readers use it in place of the counters file until it is gone. Only this tool's own
// statusline-capture-failures.json.*.event files are deleted.
async function foldCaptureFailures(file: string): Promise<void> {
  let release: (() => Promise<void>) | undefined;
  try { release = await acquireStoreLock(path.dirname(file), HOOK_LOCK_WAIT_MS); } catch { return; }
  try {
    const earlier = await readPendingFold(file);
    if (earlier) await finishFold(file, earlier);
    const base = await readCaptureFailureBase(file);
    if (!base.valid) return;
    const counts = { ...base.counts };
    const events: string[] = [];
    for (const name of await captureEventNames(file)) {
      const kind = await readEventKind(file, name);
      if (kind === undefined) continue;
      counts[kind] = (counts[kind] ?? 0) + 1;
      events.push(name);
    }
    const pending = { counts, events };
    await writePrivateFile(foldPath(file), JSON.stringify(pending));
    await finishFold(file, pending);
  } finally {
    await release();
  }
}

function validCaptureFailures(value: unknown): value is Record<string, number> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((count) => typeof count === 'number' && Number.isInteger(count) && count >= 0);
}

async function readCaptureFailureBase(file: string): Promise<{ counts: Record<string, number>; valid: boolean }> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    return validCaptureFailures(value) ? { counts: value, valid: true } : { counts: {}, valid: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { counts: {}, valid: true };
    return { counts: {}, valid: false };
  }
}

export async function readCaptureFailureReport(storeOverride?: string): Promise<{ counts: Record<string, number>; valid: boolean }> {
  const file = captureCountersPath(storeOverride);
  const pending = await readPendingFold(file);
  const base = pending ? { counts: pending.counts, valid: true } : await readCaptureFailureBase(file);
  const folded = new Set(pending?.events ?? []);
  const counts = { ...base.counts };
  for (const entry of await captureEventNames(file)) {
    if (folded.has(entry)) continue;
    const kind = await readEventKind(file, entry);
    if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return { counts, valid: base.valid };
}

export async function readCaptureFailures(storeOverride?: string): Promise<Record<string, number>> {
  return (await readCaptureFailureReport(storeOverride)).counts;
}

export async function captureStatuslineBytes(bytes: Buffer, storeOverride?: string, capturedAt = new Date(),
  dependencies: Partial<CaptureStatuslineDependencies> = {}): Promise<number> {
  const now = dependencies.now ?? Date.now;
  const openCaptureStore = dependencies.openStore ?? openStore;
  const deadline = now() + HOOK_BUDGET_MS;
  let input: unknown;
  try { input = JSON.parse(bytes.toString('utf8')); } catch { await countCaptureFailure(storeOverride, 'badJson'); return 0; }
  const value = input !== null && typeof input === 'object' ? input as Record<string, unknown> : {};
  if (!value.rate_limits || typeof value.rate_limits !== 'object') {
    await countCaptureFailure(storeOverride, 'missingRateLimits');
    return 0;
  }
  if (now() >= deadline) {
    await countCaptureFailure(storeOverride, 'budgetExceeded');
    return 0;
  }
  const remaining = deadline - now();
  const timeout = Symbol('timeout');
  let timer: NodeJS.Timeout | undefined;
  const driver = await Promise.race([
    (dependencies.availableDriver ?? availableNativeDriver)(),
    new Promise<typeof timeout>((resolve) => { timer = setTimeout(() => resolve(timeout), Math.max(0, remaining)); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  if (driver === timeout || now() >= deadline) {
    await countCaptureFailure(storeOverride, 'budgetExceeded');
    return 0;
  }
  if (driver.driver !== 'better-sqlite3') {
    await countCaptureFailure(storeOverride, 'nativeDriverUnavailable');
    return 0;
  }
  let store;
  try {
    store = await openCaptureStore({ ...(storeOverride ? { storeOverride } : {}), lockWaitMs: HOOK_LOCK_WAIT_MS });
    // Store opening cannot be cancelled, so retain the reading once that work has completed.
    return captureStatusline(store, input, capturedAt);
  } catch (error) {
    const kind: CaptureFailureKind = error instanceof Error && error.message.includes('locked past') ? 'storeLocked' : 'storeUnreadable';
    await countCaptureFailure(storeOverride, kind);
    return 0;
  } finally {
    await store?.close().catch(() => undefined);
  }
}
