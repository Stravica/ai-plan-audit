import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { systemClock, type Clock } from '../clock.js';
import { resolveOwnFolders } from '../platform/index.js';
import { recordsFromEvent, CLAUDE_READER_VERSION } from '../readers/claude/schema.js';
import { CODEX_READER_VERSION } from '../readers/codex/schema.js';
import { recordsOfStoredFile } from '../readers/codex/stored.js';
import { placeTotal, removeCountedTotal, SessionCopies, settleTotals, totalChanged, totalRecordId, type TotalChanges } from '../readers/codex/totals.js';
import {
  CURSOR_READER_VERSION,
  parseCursorLine,
  type CursorLineContext,
  type CursorLineResult,
} from '../readers/cursor/schema.js';
import { cursorRawLineFromEnvelope } from '../readers/cursor/raw.js';
import {
  compareReaderVersions,
  hashValue,
  openStore,
  storeExists,
  type RawEvent,
  type Store,
  type StoreRecord,
} from '../store/index.js';

export const FEED_CHECK_ENABLED = true;
export const RELEASE_FEED_URL = 'https://aiplanaudit.app/releases.json';
export const FEED_TEST_BASE_URL_VARIABLE = 'AIPLANAUDIT_TEST_FEED_BASE_URL';
export const FEED_MAX_BYTES = 1024 * 1024;
export const FEED_TIMEOUT_MS = 10_000;
// The daily check's request is aborted on the wall clock after this; the explicit commands keep FEED_TIMEOUT_MS.
export const DAILY_FEED_TIMEOUT_MS = 2_000;
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_CHECK_VARIABLE = 'AIPLANAUDIT_UPDATE_CHECK';

// Telemetry's rule (environmentOptOut in ../telemetry/index.ts), copied for the update check: DO_NOT_TRACK set to
// anything but empty, 0 or false is an opt-out, read first. AIPLANAUDIT_UPDATE_CHECK set to anything but empty, on, 1,
// true or yes is an opt-out, an unrecognised value included. Values are compared in any case, untrimmed.
export function updateCheckOptOut(environment: NodeJS.ProcessEnv = process.env): 'DO_NOT_TRACK' | 'AIPLANAUDIT_UPDATE_CHECK' | null {
  const doNotTrack = environment.DO_NOT_TRACK?.toLowerCase();
  if (doNotTrack !== undefined && !['', '0', 'false'].includes(doNotTrack)) return 'DO_NOT_TRACK';
  const updateCheck = environment[UPDATE_CHECK_VARIABLE]?.toLowerCase();
  if (updateCheck !== undefined && !['', 'on', '1', 'true', 'yes'].includes(updateCheck)) return 'AIPLANAUDIT_UPDATE_CHECK';
  return null;
}

export interface AdapterManifest {
  claude: string;
  codex: string;
  cursor?: string;
}

export interface ReleaseFeed {
  schema: 'aiplanaudit.release-feed.v1';
  version: string;
  date: string;
  minNode: string;
  notesUrl: string;
  adapters: AdapterManifest;
}

export type FeedCheckStatus = 'disabled' | 'current' | 'newer' | 'requiresNewerNode' | 'refused' | 'unreachable';

export interface FeedCheckResult {
  status: FeedCheckStatus;
  feed: ReleaseFeed | null;
  detail: string;
  exitCode: 0 | 2 | 3;
}

export interface RawEventManifestRow {
  vendor: string;
  count: number;
  fromReaderVersions: string[];
  targetReaderVersion: string;
}

export interface ReparseResult {
  attempted: number;
  eventsConverted: number;
  recordsAdded: number;
  recordsUpdated: number;
  remaining: number;
}

export interface UpdateResult {
  feed: FeedCheckResult;
  wouldReparse: RawEventManifestRow[];
  reparse: ReparseResult;
}

export interface DailyUpdateResult {
  status: FeedCheckStatus | 'alreadyChecked';
  checked: boolean;
  newerVersion: string | null;
  detail: string;
}

interface UpdateCheckState {
  schema: 'aiplanaudit.update-check-state.v1';
  checkedAt: string;
  version: string | null;
}

class ReleaseFeedError extends Error {
  constructor(readonly kind: 'refused' | 'unreachable', message: string) {
    super(message);
  }
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const exactKeys = (value: Record<string, unknown>, keys: string[]): boolean => {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
};

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function validNotesUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === 'aiplanaudit.app' && parsed.username === '' && parsed.password === '';
  } catch { return false; }
}

export function parseReleaseFeed(body: string): ReleaseFeed {
  let parsed: unknown;
  try { parsed = JSON.parse(body) as unknown; }
  catch { throw new ReleaseFeedError('refused', 'release feed is not JSON'); }
  const root = object(parsed);
  if (!root || !exactKeys(root, ['schema', 'version', 'date', 'minNode', 'notesUrl', 'adapters'])) {
    throw new ReleaseFeedError('refused', 'release feed fields do not match the supported schema');
  }
  if (root.schema !== 'aiplanaudit.release-feed.v1') {
    throw new ReleaseFeedError('refused', 'release feed schema is unsupported');
  }
  if (typeof root.version !== 'string' || !semverPattern.test(root.version)) {
    throw new ReleaseFeedError('refused', 'release feed version is not semver');
  }
  if (typeof root.minNode !== 'string' || !semverPattern.test(root.minNode)) {
    throw new ReleaseFeedError('refused', 'release feed minNode is not semver');
  }
  if (typeof root.date !== 'string' || !validDate(root.date)) {
    throw new ReleaseFeedError('refused', 'release feed date is invalid');
  }
  if (typeof root.notesUrl !== 'string' || !validNotesUrl(root.notesUrl)) {
    throw new ReleaseFeedError('refused', 'release feed notesUrl is invalid');
  }
  const adapters = object(root.adapters);
  const hasCursor = adapters !== undefined && Object.hasOwn(adapters, 'cursor');
  if (!adapters || !exactKeys(adapters, hasCursor ? ['claude', 'codex', 'cursor'] : ['claude', 'codex'])
    || typeof adapters.claude !== 'string' || !/^claude-\d+$/.test(adapters.claude)
    || typeof adapters.codex !== 'string' || !/^codex-\d+$/.test(adapters.codex)
    || (hasCursor && (typeof adapters.cursor !== 'string' || !/^cursor-\d+$/.test(adapters.cursor)))) {
    throw new ReleaseFeedError('refused', 'release feed adapter manifest is invalid');
  }
  return {
    schema: 'aiplanaudit.release-feed.v1',
    version: root.version,
    date: root.date,
    minNode: root.minNode,
    notesUrl: root.notesUrl,
    adapters: { claude: adapters.claude, codex: adapters.codex, ...(hasCursor ? { cursor: adapters.cursor as string } : {}) },
  };
}

function compareSemver(left: string, right: string): number {
  const parse = (value: string): { core: number[]; prerelease: string[] } => {
    const match = semverPattern.exec(value);
    if (!match) throw new Error(`invalid semver: ${value}`);
    return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4]?.split('.') ?? [] };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const order = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (order !== 0) return order;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined || rightPart === undefined) return leftPart === rightPart ? 0 : leftPart === undefined ? -1 : 1;
    if (leftPart === rightPart) continue;
    const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : undefined;
    const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : undefined;
    if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber - rightNumber;
    if (leftNumber !== undefined) return -1;
    if (rightNumber !== undefined) return 1;
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

export function releaseFeedUrl(environment: NodeJS.ProcessEnv = process.env): string {
  const base = environment[FEED_TEST_BASE_URL_VARIABLE];
  if (!base) return RELEASE_FEED_URL;
  let parsed: URL | null;
  try {
    parsed = new URL(base);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new ReleaseFeedError('refused', 'release feed test override must use HTTP with 127.0.0.1 or [::1]');
  }
  return `${parsed.toString().replace(/\/$/, '')}/releases.json`;
}

export async function readReleaseFeed(options: { url?: string; clock?: Clock; timeoutMs?: number } = {}): Promise<ReleaseFeed> {
  const clock = options.clock ?? systemClock;
  const timeoutMs = options.timeoutMs ?? FEED_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = clock.setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(options.url ?? RELEASE_FEED_URL, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      const detail = controller.signal.aborted ? `release feed request exceeded ${timeoutMs} ms`
        : `release feed request failed: ${error instanceof Error ? error.message : 'unknown error'}`;
      throw new ReleaseFeedError('unreachable', detail);
    }
    if (!response.ok) throw new ReleaseFeedError(response.status >= 300 && response.status < 400 ? 'refused' : 'unreachable',
      `release feed returned HTTP ${response.status}`);
    if (!response.body) throw new ReleaseFeedError('refused', 'release feed response has no body');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
      size += bytes.byteLength;
      if (size > FEED_MAX_BYTES) {
        controller.abort();
        throw new ReleaseFeedError('refused', `release feed response exceeds ${FEED_MAX_BYTES} bytes`);
      }
      chunks.push(bytes);
    }
    return parseReleaseFeed(new TextDecoder().decode(Buffer.concat(chunks)));
  } finally {
    timeout.cancel();
  }
}

export async function checkForUpdate(options: {
  currentVersion: string;
  enabled?: boolean;
  environment?: NodeJS.ProcessEnv;
  clock?: Clock;
  timeoutMs?: number;
}): Promise<FeedCheckResult> {
  if (!(options.enabled ?? FEED_CHECK_ENABLED)) {
    return { status: 'disabled', feed: null, detail: 'AIPLANAUDIT_UPDATE_CHECK has turned update checks off.', exitCode: 0 };
  }
  const optOut = updateCheckOptOut(options.environment);
  if (optOut === 'DO_NOT_TRACK') return { status: 'disabled', feed: null, detail: 'DO_NOT_TRACK has turned update checks off.', exitCode: 0 };
  if (optOut === 'AIPLANAUDIT_UPDATE_CHECK') {
    return { status: 'disabled', feed: null, detail: 'AIPLANAUDIT_UPDATE_CHECK has turned update checks off.', exitCode: 0 };
  }
  try {
    const feed = await readReleaseFeed({ url: releaseFeedUrl(options.environment), ...(options.clock ? { clock: options.clock } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
    const newer = compareSemver(feed.version, options.currentVersion) > 0;
    const status: FeedCheckStatus = newer && compareSemver(feed.minNode, process.versions.node) > 0
      ? 'requiresNewerNode' : newer ? 'newer' : 'current';
    const detail = status === 'requiresNewerNode'
      ? `AI Plan Audit ${feed.version} requires Node ${feed.minNode} or newer; this machine is running Node ${process.versions.node}.`
      : status === 'newer' ? `AI Plan Audit ${feed.version} is available.` : 'AI Plan Audit is current.';
    return { status, feed, detail, exitCode: 0 };
  } catch (error) {
    if (error instanceof ReleaseFeedError) {
      return { status: error.kind, feed: null, detail: error.message, exitCode: error.kind === 'refused' ? 2 : 3 };
    }
    return { status: 'unreachable', feed: null,
      detail: error instanceof Error ? error.message : 'release feed request failed', exitCode: 3 };
  }
}

const defaultReaderVersions = (): AdapterManifest => ({
  claude: CLAUDE_READER_VERSION,
  codex: CODEX_READER_VERSION,
  cursor: CURSOR_READER_VERSION,
});

function targetVersion(vendor: string, versions: AdapterManifest): string | undefined {
  return vendor === 'claude' ? versions.claude
    : vendor === 'codex' ? versions.codex
      : vendor === 'cursor' ? versions.cursor : undefined;
}

function eligibleRawEventQuery(store: Store, versions: AdapterManifest): { where: string; params: string[] } {
  const eligibleVersions = store.database.all<{ vendor: string; readerVersion: string }>(
    "SELECT DISTINCT vendor, readerVersion FROM rawEvents WHERE becameRecord = 0 AND vendor IN ('claude', 'codex', 'cursor')",
  ).filter((row) => {
    const target = targetVersion(row.vendor, versions);
    return target !== undefined && compareReaderVersions(target, row.readerVersion) > 0;
  });
  if (eligibleVersions.length === 0) return { where: '0 = 1', params: [] };
  return {
    where: `becameRecord = 0 AND (${eligibleVersions.map(() => '(vendor = ? AND readerVersion = ?)').join(' OR ')})`,
    params: eligibleVersions.flatMap((row) => [row.vendor, row.readerVersion]),
  };
}

function* eligibleRawEvents(store: Store, query: { where: string; params: string[] }): IterableIterator<RawEvent> {
  let after: Pick<RawEvent, 'vendor' | 'sourceFile' | 'sourceOffset'> | undefined;
  while (true) {
    const afterWhere = after
      ? 'AND (vendor > ? OR (vendor = ? AND sourceFile > ?) OR (vendor = ? AND sourceFile = ? AND sourceOffset > ?))'
      : '';
    const afterParams = after
      ? [after.vendor, after.vendor, after.sourceFile, after.vendor, after.sourceFile, after.sourceOffset]
      : [];
    const batch = store.database.all<RawEvent>(
      `SELECT * FROM rawEvents WHERE ${query.where} ${afterWhere} ORDER BY vendor, sourceFile, sourceOffset LIMIT 256`,
      [...query.params, ...afterParams],
    );
    if (batch.length === 0) return;
    after = batch[batch.length - 1];
    yield* batch;
  }
}

export function rawEventsForManifest(store: Store, adapters: AdapterManifest): RawEventManifestRow[] {
  const groups = new Map<string, { vendor: string; versions: Set<string>; target: string; count: number }>();
  const eligible = eligibleRawEventQuery(store, adapters);
  const rows = store.database.all<{ vendor: string; readerVersion: string; count: number }>(
    `SELECT vendor, readerVersion, COUNT(*) AS count FROM rawEvents WHERE ${eligible.where}
      GROUP BY vendor, readerVersion ORDER BY vendor, readerVersion`, eligible.params,
  );
  for (const row of rows) {
    const target = targetVersion(row.vendor, adapters) as string;
    const group = groups.get(row.vendor) ?? { vendor: row.vendor, versions: new Set<string>(), target, count: 0 };
    group.count += row.count;
    group.versions.add(row.readerVersion);
    groups.set(row.vendor, group);
  }
  return [...groups.values()].sort((left, right) => left.vendor.localeCompare(right.vendor)).map((group) => ({
    vendor: group.vendor,
    count: group.count,
    fromReaderVersions: [...group.versions].sort(compareReaderVersions),
    targetReaderVersion: group.target,
  }));
}

export type CursorLineParser = (line: string, context: CursorLineContext) => CursorLineResult;

export interface ReparseOptions {
  cursorLineParser?: CursorLineParser;
}

function recordsFromRawEvent(event: RawEvent, readerVersion: string, machineId: string,
  codexRecords: ReadonlyMap<number, StoreRecord>, cursorLineParser: CursorLineParser): StoreRecord[] {
  if (event.vendor === 'codex') {
    const record = codexRecords.get(event.sourceOffset);
    return record ? [{ ...record, readerVersion }] : [];
  }
  let envelope: unknown;
  try { envelope = JSON.parse(event.envelope) as unknown; } catch { return []; }
  const value = object(envelope);
  if (!value || value.parseError === true) return [];
  if (event.vendor === 'claude') {
    return recordsFromEvent(value, { machineId, sourceFile: event.sourceFile, sourceOffset: event.sourceOffset })
      .map((record) => ({ ...record, readerVersion }));
  }
  if (event.vendor !== 'cursor') return [];
  const raw = cursorRawLineFromEnvelope(value);
  if (!raw) return [];
  const parsed = cursorLineParser(raw.line, {
    machineId,
    relativeFile: raw.relativeFileHash,
    sourceFile: event.sourceFile,
    sourceOffset: event.sourceOffset,
  });
  return parsed.kind === 'record' ? [{ ...parsed.record,
    id: `cursor:log:${raw.relativeFileHash}:${raw.lineHash ?? hashValue(raw.line)}`, readerVersion }] : [];
}

export async function reparseRawEvents(store: Store, readerVersions: AdapterManifest = defaultReaderVersions(),
  options: ReparseOptions = {}): Promise<ReparseResult> {
  const eligible = eligibleRawEventQuery(store, readerVersions);
  const cursorLineParser = options.cursorLineParser ?? parseCursorLine;
  const result: ReparseResult = { attempted: 0, eventsConverted: 0, recordsAdded: 0, recordsUpdated: 0, remaining: 0 };
  await store.transaction(async () => {
    let codexSourceFile: string | undefined;
    let codexRecords: ReadonlyMap<number, StoreRecord> = new Map();
    // Running totals' rows: the ones added here, and the ones that were there before, as they were.
    const addedTotals = new Set<string>();
    const changedTotals = new Map<string, StoreRecord>();
    const replacedTotals = new Set<string>();
    const met = new Set<string>();
    // By file, the lines of running totals converted here.
    const convertedTotals = new Map<string, number[]>();
    const change = (row: StoreRecord): void => { if (!addedTotals.has(row.id) && !changedTotals.has(row.id)) changedTotals.set(row.id, row); };
    const changes: TotalChanges = {
      freed: new Map(), left: new Map(),
      adding: (id) => { if (!changedTotals.has(id)) { addedTotals.add(id); result.recordsAdded += 1; } },
      moving: change,
      removing: (row) => { change(row); if (addedTotals.delete(row.id)) result.recordsAdded -= 1; },
      meeting: (one, other) => { met.add(one).add(other); },
    };
    for (const event of eligibleRawEvents(store, eligible)) {
      result.attempted += 1;
      const readerVersion = targetVersion(event.vendor, readerVersions) as string;
      if (event.vendor === 'codex' && event.sourceFile !== codexSourceFile) {
        // A Codex line's record depends on the lines before it, so the file's stored lines are read as a scan reads the file.
        codexSourceFile = event.sourceFile;
        const stored = recordsOfStoredFile(store, event.sourceFile);
        codexRecords = stored.records;
        convertedTotals.set(event.sourceFile, []);
        if (stored.replaced) {
          removeCountedTotal(store, event.sourceFile, stored.replaced, changes);
          replacedTotals.add(totalRecordId(stored.replaced));
        }
      }
      const records = recordsFromRawEvent(event, readerVersion, store.machineId, codexRecords, cursorLineParser);
      if (records.length === 0) continue;
      if (event.vendor === 'codex' && event.eventKind === 'event_msg/token_count') {
        for (const record of records) placeTotal(store, record, changes);
        store.insertRawEvent({ ...event, readerVersion, becameRecord: true });
        convertedTotals.get(event.sourceFile)?.push(event.sourceOffset);
        continue;
      }
      for (const record of records) {
        const outcome = store.upsertRecord(record);
        if (outcome === 'added') result.recordsAdded += 1;
        if (outcome === 'updated') result.recordsUpdated += 1;
      }
      result.eventsConverted += 1;
      if (event.vendor === 'cursor') {
        store.database.run('DELETE FROM rawEvents WHERE vendor = ? AND sourceFile = ? AND sourceOffset = ?',
          [event.vendor, event.sourceFile, event.sourceOffset]);
      } else {
        store.insertRawEvent({ ...event, readerVersion, becameRecord: true });
      }
    }
    // A total can be covered by a file with no event of its own left to re-parse. The list of copies is a scan's to write.
    if (convertedTotals.size > 0) {
      const copies = SessionCopies.stored(store) ?? SessionCopies.ofStore(store);
      copies.include(store, met);
      settleTotals(store, copies, convertedTotals.keys(), new Map(), changes);
    }
    for (const [sourceFile, offsets] of convertedTotals) {
      for (const offset of offsets) {
        result.eventsConverted += store.database.get<{ becameRecord: number }>(
          "SELECT becameRecord FROM rawEvents WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset = ?", [sourceFile, offset])?.becameRecord ?? 0;
      }
    }
    for (const [id, before] of changedTotals) {
      const now = store.database.get<StoreRecord>('SELECT * FROM records WHERE id = ?', [id]);
      if (now ? totalChanged(before, now) : !replacedTotals.has(id)) result.recordsUpdated += 1;
    }
  });
  result.remaining = result.attempted - result.eventsConverted;
  return result;
}

const emptyReparse = (): ReparseResult => ({ attempted: 0, eventsConverted: 0, recordsAdded: 0, recordsUpdated: 0, remaining: 0 });

export async function performUpdate(options: {
  storeOverride?: string;
  currentVersion: string;
  enabled?: boolean;
  environment?: NodeJS.ProcessEnv;
  clock?: Clock;
  readerVersions?: AdapterManifest;
}): Promise<UpdateResult> {
  const feed = await checkForUpdate(options);
  let wouldReparse: RawEventManifestRow[] = [];
  let reparse = emptyReparse();
  if (await storeExists(options.storeOverride)) {
    const store = await openStore({ ...(options.storeOverride ? { storeOverride: options.storeOverride } : {}) });
    try {
      if (feed.feed) wouldReparse = rawEventsForManifest(store, feed.feed.adapters);
      reparse = await reparseRawEvents(store, options.readerVersions ?? defaultReaderVersions());
    } finally { await store.close(); }
  }
  return { feed, wouldReparse, reparse };
}

export function updateCheckStatePath(storeOverride?: string): string {
  return path.join(resolveOwnFolders(storeOverride).data, 'update-check.json');
}

// A missing state file, or one that does not parse, reads as absent, as one of another schema does; a state file that
// cannot be read for any other reason throws, so the daily check makes no request.
async function readUpdateState(storeOverride?: string): Promise<UpdateCheckState | undefined> {
  let text: string;
  try {
    text = await readFile(updateCheckStatePath(storeOverride), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { return undefined; }
  const value = object(parsed);
  if (!value || value.schema !== 'aiplanaudit.update-check-state.v1' || typeof value.checkedAt !== 'string'
    || Number.isNaN(Date.parse(value.checkedAt)) || !(value.version === null || typeof value.version === 'string')) return undefined;
  return { schema: 'aiplanaudit.update-check-state.v1', checkedAt: value.checkedAt, version: value.version as string | null };
}

// The newer version named by the newest answer there is: this run's, or without one the stored answer of an earlier check.
export async function knownNewerVersion(check: FeedCheckResult, currentVersion: string, storeOverride?: string): Promise<string | null> {
  const known = check.feed ? check.feed.version : (await readUpdateState(storeOverride).catch(() => undefined))?.version ?? null;
  try { return known !== null && compareSemver(known, currentVersion) > 0 ? known : null; } catch { return null; }
}

async function writeUpdateState(storeOverride: string | undefined, state: UpdateCheckState): Promise<void> {
  const target = updateCheckStatePath(storeOverride);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.update-check.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function maybeRunDailyUpdateCheck(options: {
  storeOverride?: string;
  currentVersion: string;
  enabled?: boolean;
  environment?: NodeJS.ProcessEnv;
  clock?: Clock;
}): Promise<DailyUpdateResult> {
  if (!(options.enabled ?? FEED_CHECK_ENABLED)) {
    return { status: 'disabled', checked: false, newerVersion: null, detail: 'AIPLANAUDIT_UPDATE_CHECK has turned update checks off.' };
  }
  // An opt-out stops the daily check before any state read, state write or request.
  const optOut = updateCheckOptOut(options.environment);
  if (optOut === 'DO_NOT_TRACK') return { status: 'disabled', checked: false, newerVersion: null, detail: 'DO_NOT_TRACK has turned update checks off.' };
  if (optOut === 'AIPLANAUDIT_UPDATE_CHECK') {
    return { status: 'disabled', checked: false, newerVersion: null, detail: 'AIPLANAUDIT_UPDATE_CHECK has turned update checks off.' };
  }
  const clock = options.clock ?? systemClock;
  const state = await readUpdateState(options.storeOverride);
  const stateAge = state ? clock.now() - Date.parse(state.checkedAt) : undefined;
  if (state && stateAge !== undefined && stateAge >= 0 && stateAge < UPDATE_CHECK_INTERVAL_MS) {
    return { status: 'alreadyChecked', checked: false, newerVersion: state.version, detail: 'An update check ran in the last 24 hours.' };
  }
  // The attempt is recorded before anything else on the daily path writes and before the request leaves; a record that
  // cannot be written throws here, so no request is made and the check is not tried on every command.
  const checkedAt = new Date(clock.now()).toISOString();
  await writeUpdateState(options.storeOverride, { schema: 'aiplanaudit.update-check-state.v1', checkedAt, version: null });
  if (await storeExists(options.storeOverride)) {
    const store = await openStore({ ...(options.storeOverride ? { storeOverride: options.storeOverride } : {}) });
    try { await reparseRawEvents(store); } finally { await store.close(); }
  }
  const check = await checkForUpdate({ ...options, enabled: true, clock, timeoutMs: DAILY_FEED_TIMEOUT_MS });
  const newerVersion = check.status === 'newer' ? check.feed?.version ?? null : null;
  if (newerVersion) {
    await writeUpdateState(options.storeOverride, { schema: 'aiplanaudit.update-check-state.v1', checkedAt, version: newerVersion })
      .catch(() => undefined);
  }
  return { status: check.status, checked: true, newerVersion, detail: check.detail };
}
