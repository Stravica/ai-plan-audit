import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveOwnFolders } from '../platform/index.js';
import { openDatabase, type Database, type SqlValue } from './database.js';
import { availableDriver } from './database.js';
import { sweepVendorCopies } from './copies.js';
import { acquireStoreLock } from './lock.js';
import { LATEST_SCHEMA_VERSION, migrate, NewerStoreError } from './migrations.js';

export { COPY_FAILURE_TEST_VARIABLE, CopyFolderBlockedError, CopyFolderUnwritableError, CopySpaceError, DataFolderCopyError, VENDOR_COPIES_FOLDER, UNTIMED_RUN_LIMIT_MS, VENDOR_COPY_RUN_MARKER, inspectVendorCopies, setVendorCopyNoticeListener, sweepVendorCopies, vendorCopiesFolder, vendorCopyRunLive, vendorCopyRunMarkerText } from './copies.js';
export { LOCK_STALE_MS, LOCK_WAIT_MS, acquireStoreLock, inspectLockState, type LockState } from './lock.js';
export { LATEST_SCHEMA_VERSION } from './migrations.js';
export { WASM_STORE_MAX_BYTES, WasmStoreTooLargeError, WasmStoreWalError, type Database } from './database.js';

export interface StoreRecord {
  id: string;
  vendor: string;
  machineId: string;
  accountId: string | null;
  sessionId: string | null;
  parentSessionId: string | null;
  projectKey: string | null;
  model: string | null;
  tier: 'standard' | 'fast' | 'priority' | 'batch' | 'long-context';
  // The tier as the vendor's log words it, only where tier cannot say it; tier then says standard, and pricing reads this first.
  tierName?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  reasoningTokens: number;
  at: string;
  localDay: string;
  readerVersion: string;
  sourceFile: string;
  sourceOffset: number;
}

export interface RawEvent {
  vendor: string;
  sourceFile: string;
  sourceOffset: number;
  sniffedVersion: string;
  readerVersion: string;
  eventKind: string;
  becameRecord: boolean;
  envelope: string;
}

export interface RawEventAggregate {
  vendor: string;
  sniffedVersion: string;
  eventKind: string;
  count: number;
  unparsedLines: number;
}

export interface Cursor {
  sourceFile: string;
  size: number;
  mtime: number;
  byteOffset: number;
  readerVersion: string;
}

export interface StoredReceipt { id: string; inputsHash: string; body: string; createdAt: string }

export interface CursorBilledUsage {
  eventDigest: string;
  at: string;
  kind: string;
  model: string;
  maxMode: boolean | string;
  cacheWriteTokens: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  billedAmount: string;
  free: boolean;
}

export interface CursorBilledUsageQuery {
  since?: string;
  until?: string;
  model?: string;
}

export interface CursorBilledUsageSpan {
  first: string;
  last: string;
}

export interface QuotaObservation {
  quotaObservationId: string;
  vendor: 'claude' | 'codex';
  machineId: string;
  accountId: string | null;
  windowLabel: string;
  windowMinutes: number | null;
  usedPercent: number;
  resetsAt: string | null;
  observedAt: string;
  scope: string;
  source: 'statusline' | 'rollout' | 'endpoint' | 'claudeUsage';
  // The vendor's own word for how close the limit is, as read; none on a reading whose source gives no such word.
  severity?: string | null;
}

export type ReconcileCategory = 'subagents' | 'rewrittenTranscripts' | 'priceTable' | 'forksAndResumes' | 'unknown';

export interface Correction {
  id: string;
  sourceHash: string;
  vendor: 'claude' | 'codex';
  localDay: string;
  model: string;
  category: ReconcileCategory;
  tokenDelta: number;
  costMicroUnitsDelta: number;
  reason: string;
  author: 'user';
  createdAt: string;
}

export interface Store {
  path: string;
  database: Database;
  readonly: boolean;
  machineId: string;
  schemaVersion: number;
  insertRecord(record: StoreRecord): boolean;
  upsertRecord(record: StoreRecord): RecordWriteResult;
  insertRawEvent(event: RawEvent): void;
  removeRecord(id: string): void;
  removeQuotaObservation(id: string): void;
  markNotRecord(event: Pick<RawEvent, 'vendor' | 'sourceFile' | 'sourceOffset'>): void;
  getCursor(sourceFile: string): Cursor | undefined;
  putCursor(cursor: Cursor): void;
  records(): StoreRecord[];
  recordIds(): string[];
  queryRecords(query: RecordQuery): StoreRecord[];
  iterateRecords(query: RecordQuery): IterableIterator<StoreRecord>;
  iterateRecordContentsById(query: RecordQuery): IterableIterator<string>;
  rawEvents(): RawEvent[];
  rawEventVersions(): Array<{ vendor: string; sniffedVersion: string }>;
  rawEventAggregates(): RawEventAggregate[];
  insertQuotaObservation(observation: QuotaObservation): boolean;
  quotaObservations(): QuotaObservation[];
  iterateQuotaObservations(): IterableIterator<QuotaObservation>;
  corrections(sourceHash?: string): Correction[];
  insertCorrection(correction: Correction): boolean;
  cursorBilledUsage(query?: CursorBilledUsageQuery): CursorBilledUsage[];
  iterateCursorBilledUsage(query?: CursorBilledUsageQuery): IterableIterator<CursorBilledUsage>;
  cursorBilledUsageBounds(): { first: string; last: string } | null;
  cursorBilledUsageSpans(): CursorBilledUsageSpan[];
  receipt(id: string): StoredReceipt | undefined;
  putReceipt(receipt: StoredReceipt): void;
  transaction<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type RecordWriteResult = 'added' | 'updated' | 'unchanged' | 'keptNewer';

export interface OpenStoreOptions {
  storeOverride?: string;
  readonly?: boolean;
  forceWasm?: boolean;
  lockWaitMs?: number;
  onPersist?: () => void;
  beforeWasmRename?: () => void;
}

export interface StoreInspection {
  path: string;
  exists: boolean;
  schemaVersion: number | null;
  driver: string;
  driverReason: string;
  wal: boolean;
  integrityCheck: 'ok' | 'failed' | 'notChecked';
  integrityDetail: string | null;
  sizeBytes: number;
}

export interface RecordQuery {
  since?: string;
  until?: string;
  vendor?: string;
  account?: string;
  machine?: string;
  model?: string;
}

export function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeProjectPath(value: string): string {
  return value.replaceAll('\\', '/')
    .replace(/^\/mnt\/([a-zA-Z])\//, (_, drive: string) => `${drive.toLowerCase()}:/`)
    .replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`)
    .replace(/\/$/, '').toLowerCase();
}

const localDayFormatters = new Map<string, Intl.DateTimeFormat>();

export function localDay(at: string, timeZone?: string): string {
  const key = timeZone ?? '';
  let formatter = localDayFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      ...(timeZone ? { timeZone } : {}),
      year: 'numeric', month: '2-digit', day: '2-digit',
    });
    localDayFormatters.set(key, formatter);
  }
  const parts = formatter.formatToParts(new Date(at));
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

export const recordColumns = [
  'id', 'vendor', 'machineId', 'accountId', 'sessionId', 'parentSessionId', 'projectKey', 'model', 'tier',
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'reasoningTokens',
  'at', 'localDay', 'readerVersion', 'sourceFile', 'sourceOffset', 'tierName',
] as const;

const recordSelection = recordColumns.join(', ');

const protectedRecordColumns = new Set<keyof StoreRecord>(['id', 'machineId']);

export function compareReaderVersions(left: string, right: string): number {
  const parse = (value: string): { prefix: string; version: number } => {
    const match = /^(.*?)-(\d+)$/.exec(value);
    return match ? { prefix: match[1] ?? value, version: Number(match[2]) } : { prefix: value, version: 0 };
  };
  const a = parse(left);
  const b = parse(right);
  return a.prefix === b.prefix ? a.version - b.version : a.prefix.localeCompare(b.prefix);
}

export function recordNewer(incoming: StoreRecord, stored: StoreRecord): boolean {
  const readerOrder = compareReaderVersions(incoming.readerVersion, stored.readerVersion);
  if (readerOrder !== 0) return readerOrder > 0;
  const timeOrder = Date.parse(incoming.at) - Date.parse(stored.at);
  if (timeOrder !== 0) return timeOrder > 0;
  return incoming.sourceFile === stored.sourceFile && incoming.sourceOffset > stored.sourceOffset;
}

// A record without a tier word reads, and is digested, as it was before the column came: no receipt id moves for it.
// The row is the driver's own new object and tierName its last field, so taking it off copies nothing: a report reads
// every record.
function recordRow(row: StoreRecord): StoreRecord {
  if (row.tierName === null) delete row.tierName;
  return row;
}

export function recordContent(record: StoreRecord): string {
  return JSON.stringify(Object.fromEntries(recordColumns.filter((column) => column !== 'tierName' || (record.tierName ?? null) !== null)
    .map((column) => [column, record[column]])));
}

// The field that holds the figures of a receipt that can lack them: 0.1.0 saved these three kinds without.
const receiptFigures: Readonly<Record<string, string>> = { quota: 'rows', rate: 'summaries', drift: 'rows' };

// The saved body with the figures of the same receipt made again, or undefined where nothing is missing from it.
function withFigures(saved: string, made: string): string | undefined {
  const read = (body: string): Record<string, unknown> => {
    try { return Object(JSON.parse(body)) as Record<string, unknown>; } catch { return {}; }
  };
  const [before, now] = [read(saved), read(made)];
  const field = typeof before.kind === 'string' && before.kind === now.kind && Object.hasOwn(receiptFigures, before.kind) ? receiptFigures[before.kind] : undefined;
  if (field === undefined || Object.hasOwn(before, field) || now[field] === undefined) return undefined;
  return JSON.stringify({ ...before, [field]: now[field] });
}

function recordValues(record: StoreRecord): SqlValue[] {
  return recordColumns.map((column) => record[column] ?? null);
}

interface StoredCursorBilledUsage extends Omit<CursorBilledUsage, 'maxMode' | 'free'> {
  maxModeBoolean: number | null;
  maxModeRaw: string | null;
  free: number;
}

const cursorBilledUsageRow = (row: StoredCursorBilledUsage): CursorBilledUsage => ({
  eventDigest: row.eventDigest,
  at: row.at,
  kind: row.kind,
  model: row.model,
  maxMode: row.maxModeBoolean === null ? row.maxModeRaw ?? '' : row.maxModeBoolean === 1,
  cacheWriteTokens: row.cacheWriteTokens,
  inputTokens: row.inputTokens,
  cacheReadTokens: row.cacheReadTokens,
  outputTokens: row.outputTokens,
  totalTokens: row.totalTokens,
  billedAmount: row.billedAmount,
  free: row.free === 1,
});

function cursorBilledUsageQuery(query: CursorBilledUsageQuery = {}): { sql: string; params: SqlValue[] } {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (query.since) { where.push('julianday(at) >= julianday(?)'); params.push(query.since); }
  if (query.until) { where.push('julianday(at) <= julianday(?)'); params.push(query.until); }
  if (query.model) { where.push('model = ?'); params.push(query.model); }
  return {
    sql: `SELECT eventDigest, at, kind, model, maxModeBoolean, maxModeRaw, cacheWriteTokens, inputTokens,
      cacheReadTokens, outputTokens, totalTokens, billedAmount, free FROM cursorBilledUsage
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY julianday(at), eventDigest`,
    params,
  };
}

async function pathIsFile(target: string): Promise<boolean> {
  try { return (await stat(target)).isFile(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

const storedSchemaVersion = (database: Database): number => {
  const value = Number(database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schemaVersion'")?.value ?? 0);
  if (!Number.isFinite(value) || !Number.isInteger(value)) throw new Error('store schemaVersion must be a finite integer');
  return value;
};

function refuseNewerSchema(schemaVersion: number): void {
  if (schemaVersion > LATEST_SCHEMA_VERSION) {
    throw new NewerStoreError(schemaVersion);
  }
}

function databaseOptions(file: string, readonly: boolean, options: OpenStoreOptions) {
  return {
    file,
    readonly,
    ...(options.forceWasm === undefined ? {} : { forceWasm: options.forceWasm }),
    ...(options.onPersist === undefined ? {} : { onPersist: options.onPersist }),
    ...(options.beforeWasmRename === undefined ? {} : { beforeWasmRename: options.beforeWasmRename }),
  };
}

function recordQuery(query: RecordQuery, order = 'julianday(at), id', select = recordSelection): { sql: string; params: SqlValue[] } {
  const where: string[] = [];
  const params: SqlValue[] = [];
  const add = (clause: string, value: SqlValue): void => { where.push(clause); params.push(value); };
  if (query.since) add('julianday(at) >= julianday(?)', query.since);
  if (query.until) add('julianday(at) <= julianday(?)', query.until);
  if (query.vendor) add('vendor = ?', query.vendor);
  if (query.account) add('accountId = ?', query.account);
  if (query.machine) add('machineId = ?', query.machine);
  if (query.model) add('model = ?', query.model);
  return { sql: `SELECT ${select} FROM records${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}`, params };
}

export function storeFile(storeOverride?: string): string {
  return path.join(resolveOwnFolders(storeOverride).data, 'store.db');
}

export async function storeExists(storeOverride?: string): Promise<boolean> {
  try { return (await stat(storeFile(storeOverride))).isFile(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// store.db and its SQLite side files are private to the user. SQLite creates -wal, -shm and -journal with the
// database file's own mode, so a 0600 store.db keeps them 0600 too; files that are already wider are tightened.
async function tightenStoreFiles(file: string): Promise<void> {
  if (process.platform === 'win32') return;
  for (const target of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
    try {
      const details = await lstat(target);
      if (details.isFile() && (details.mode & 0o077) !== 0) await chmod(target, details.mode & 0o700);
    } catch { /* absent, or not ours to change: the open goes on */ }
  }
}

async function createPrivateStoreFile(file: string): Promise<void> {
  try { await (await open(file, 'wx', 0o600)).close(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

export async function openStore(options: OpenStoreOptions = {}): Promise<Store> {
  const readonly = options.readonly ?? false;
  const folder = resolveOwnFolders(options.storeOverride).data;
  if (await pathIsFile(folder)) throw new Error(`store folder is a file: ${folder}`);
  if (!readonly) await mkdir(folder, { recursive: true });
  const file = path.join(folder, 'store.db');
  const exists = await storeExists(options.storeOverride);
  if (readonly && !exists) throw new Error(`store does not exist: ${file}`);
  if (exists) await tightenStoreFiles(file);
  if (!readonly && exists) {
    const probe = await openDatabase(databaseOptions(file, true, options));
    try { refuseNewerSchema(storedSchemaVersion(probe)); } finally { await probe.close(); }
  }
  let release = readonly ? undefined : await acquireStoreLock(folder, options.lockWaitMs);
  let database: Database | undefined;
  try {
    if (!readonly) {
      await sweepVendorCopies(folder);
      await createPrivateStoreFile(file);
    }
    if (!readonly && exists) {
      const probe = await openDatabase(databaseOptions(file, true, options));
      try { refuseNewerSchema(storedSchemaVersion(probe)); } finally { await probe.close(); }
    }
    database = await openDatabase(databaseOptions(file, readonly, options));
    let schemaVersion = readonly
      ? storedSchemaVersion(database)
      : migrate(database);
    refuseNewerSchema(schemaVersion);
    if (readonly && schemaVersion < LATEST_SCHEMA_VERSION) {
      await database.close();
      database = undefined;
      release = await acquireStoreLock(folder, options.lockWaitMs);
      const probe = await openDatabase(databaseOptions(file, true, options));
      try {
        schemaVersion = storedSchemaVersion(probe);
        refuseNewerSchema(schemaVersion);
      } finally { await probe.close(); }
      if (schemaVersion < LATEST_SCHEMA_VERSION) {
        const migrationDatabase = await openDatabase(databaseOptions(file, false, options));
        try { schemaVersion = migrate(migrationDatabase); } finally { await migrationDatabase.close(); }
      }
      await release();
      release = undefined;
      database = await openDatabase(databaseOptions(file, true, options));
    }
    let machineId = database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'machineId'")?.value ?? '';
    if (!readonly && !machineId) {
      machineId = randomUUID();
      database.run("INSERT INTO meta(key, value) VALUES ('machineId', ?)", [machineId]);
      database.run("INSERT OR IGNORE INTO meta(key, value) VALUES ('firstRun', ?)", [new Date().toISOString()]);
    }
    const active = database;
    const upsertRecord = (record: StoreRecord): RecordWriteResult => {
      if (readonly) throw new Error('store is read-only');
      const stored = active.get<StoreRecord>(`SELECT ${recordSelection} FROM records WHERE id = ?`, [record.id]);
      if (!stored) {
        const placeholders = recordColumns.map(() => '?').join(', ');
        active.run(`INSERT INTO records(${recordColumns.join(', ')}) VALUES (${placeholders})`, recordValues(record));
        return 'added';
      }
      const merged = { ...record, id: stored.id, machineId: stored.machineId };
      if (recordContent(merged) === recordContent(stored)) return 'unchanged';
      if (!recordNewer(record, stored)) return recordContent(record) === recordContent(stored) ? 'unchanged' : 'keptNewer';
      const mutable = recordColumns.filter((column) => !protectedRecordColumns.has(column));
      active.run(`UPDATE records SET ${mutable.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
        [...mutable.map((column) => record[column] ?? null), stored.id]);
      return 'updated';
    };
    return {
      path: file,
      database: active,
      readonly,
      machineId,
      schemaVersion,
      insertRecord(record) {
        return upsertRecord(record) === 'added';
      },
      upsertRecord,
      insertRawEvent(event) {
        if (readonly) throw new Error('store is read-only');
        active.run(`INSERT OR REPLACE INTO rawEvents
          (vendor, sourceFile, sourceOffset, sniffedVersion, readerVersion, eventKind, becameRecord, envelope)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [event.vendor, event.sourceFile, event.sourceOffset, event.sniffedVersion,
          event.readerVersion, event.eventKind, event.becameRecord ? 1 : 0, event.envelope]);
      },
      removeRecord(id) {
        if (readonly) throw new Error('store is read-only');
        active.run('DELETE FROM records WHERE id = ?', [id]);
      },
      removeQuotaObservation(id) {
        if (readonly) throw new Error('store is read-only');
        active.run('DELETE FROM quotaObservations WHERE quotaObservationId = ?', [id]);
      },
      markNotRecord(event) {
        if (readonly) throw new Error('store is read-only');
        active.run('UPDATE rawEvents SET becameRecord = 0 WHERE vendor = ? AND sourceFile = ? AND sourceOffset = ?',
          [event.vendor, event.sourceFile, event.sourceOffset]);
      },
      getCursor(sourceFile) {
        return active.get<Cursor>('SELECT sourceFile, size, mtime, byteOffset, readerVersion FROM cursors WHERE sourceFile = ?', [sourceFile]);
      },
      putCursor(cursor) {
        if (readonly) throw new Error('store is read-only');
        active.run(`INSERT OR REPLACE INTO cursors(sourceFile, size, mtime, byteOffset, readerVersion)
          VALUES (?, ?, ?, ?, ?)`, [cursor.sourceFile, cursor.size, cursor.mtime, cursor.byteOffset, cursor.readerVersion]);
      },
      records() {
        return active.all<StoreRecord>(`SELECT ${recordSelection} FROM records ORDER BY at, id`).map(recordRow);
      },
      recordIds() {
        return active.all<{ id: string }>('SELECT id FROM records ORDER BY id').map((row) => row.id);
      },
      queryRecords(query) {
        const bounded = recordQuery(query);
        return active.all<StoreRecord>(bounded.sql, bounded.params).map(recordRow);
      },
      iterateRecords(query) {
        const bounded = recordQuery(query);
        // The driver's own rows, whose tierName may be null: a step between for each would grow the memory of a report.
        return active.iterate<StoreRecord>(bounded.sql, bounded.params);
      },
      *iterateRecordContentsById(query) {
        const object = (columns: readonly string[]): string => `json_object(${columns.flatMap((column) => [`'${column}'`, column]).join(', ')})`;
        const json = `CASE WHEN tierName IS NULL THEN ${object(recordColumns.filter((column) => column !== 'tierName'))} ELSE ${object(recordColumns)} END AS content`;
        const bounded = recordQuery(query, 'id', json);
        for (const row of active.iterate<{ content: string }>(bounded.sql, bounded.params)) yield row.content;
      },
      rawEvents() {
        return active.all<RawEvent>('SELECT * FROM rawEvents ORDER BY sourceFile, sourceOffset');
      },
      rawEventVersions() {
        return active.all<{ vendor: string; sniffedVersion: string }>(
          'SELECT DISTINCT vendor, sniffedVersion FROM rawEvents ORDER BY vendor, sniffedVersion',
        );
      },
      rawEventAggregates() {
        return active.all<RawEventAggregate>(`SELECT vendor, sniffedVersion, eventKind, COUNT(*) AS count,
          SUM(CASE WHEN envelope LIKE '%"parseError":true%' THEN 1 ELSE 0 END) AS unparsedLines
          FROM rawEvents GROUP BY vendor, sniffedVersion, eventKind ORDER BY vendor, sniffedVersion, eventKind`);
      },
      insertQuotaObservation(observation) {
        if (readonly) throw new Error('store is read-only');
        return active.run(`INSERT OR IGNORE INTO quotaObservations
          (quotaObservationId, vendor, machineId, accountId, windowLabel, windowMinutes, usedPercent, resetsAt, observedAt, scope, source, severity)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [observation.quotaObservationId, observation.vendor, observation.machineId,
          observation.accountId, observation.windowLabel, observation.windowMinutes, observation.usedPercent, observation.resetsAt,
          observation.observedAt, observation.scope, observation.source, observation.severity ?? null]).changes > 0;
      },
      quotaObservations() {
        return active.all<QuotaObservation>('SELECT * FROM quotaObservations ORDER BY observedAt, quotaObservationId');
      },
      iterateQuotaObservations() {
        return active.iterate<QuotaObservation>('SELECT * FROM quotaObservations ORDER BY observedAt, quotaObservationId');
      },
      corrections(sourceHash) {
        return sourceHash
          ? active.all<Correction>('SELECT * FROM corrections WHERE sourceHash = ? ORDER BY createdAt, id', [sourceHash])
          : active.all<Correction>('SELECT * FROM corrections ORDER BY createdAt, id');
      },
      insertCorrection(correction) {
        if (readonly) throw new Error('store is read-only');
        return active.run(`INSERT OR IGNORE INTO corrections
          (id, sourceHash, vendor, localDay, model, category, tokenDelta, costMicroUnitsDelta, reason, author, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [correction.id, correction.sourceHash, correction.vendor,
          correction.localDay, correction.model, correction.category, correction.tokenDelta, correction.costMicroUnitsDelta,
          correction.reason, correction.author, correction.createdAt]).changes > 0;
      },
      cursorBilledUsage(query = {}) {
        const bounded = cursorBilledUsageQuery(query);
        return active.all<StoredCursorBilledUsage>(bounded.sql, bounded.params).map(cursorBilledUsageRow);
      },
      *iterateCursorBilledUsage(query = {}) {
        const bounded = cursorBilledUsageQuery(query);
        for (const row of active.iterate<StoredCursorBilledUsage>(bounded.sql, bounded.params)) yield cursorBilledUsageRow(row);
      },
      cursorBilledUsageBounds() {
        const row = active.get<{ first: string | null; last: string | null }>(
          'SELECT MIN(at) AS first, MAX(at) AS last FROM cursorBilledUsage',
        );
        return row?.first && row.last ? { first: row.first, last: row.last } : null;
      },
      cursorBilledUsageSpans() {
        const spans = new Map<string, CursorBilledUsageSpan>();
        for (const row of active.all<{ body: string }>('SELECT body FROM receipts ORDER BY id')) {
          try {
            const receipt = JSON.parse(row.body) as {
              kind?: string;
              input?: { atRange?: { first?: unknown; last?: unknown } };
            };
            const first = receipt.input?.atRange?.first;
            const last = receipt.input?.atRange?.last;
            if (receipt.kind === 'cursorImport' && typeof first === 'string' && typeof last === 'string') {
              spans.set(`${first}\n${last}`, { first, last });
            }
          } catch {
            continue;
          }
        }
        return [...spans.values()].sort((left, right) => left.first.localeCompare(right.first) || left.last.localeCompare(right.last));
      },
      receipt(id) { return active.get<StoredReceipt>('SELECT id, inputsHash, body, createdAt FROM receipts WHERE id = ?', [id]); },
      putReceipt(receipt) {
        if (readonly) throw new Error('store is read-only');
        if (active.run('INSERT OR IGNORE INTO receipts(id, inputsHash, body, createdAt) VALUES (?, ?, ?, ?)',
          [receipt.id, receipt.inputsHash, receipt.body, receipt.createdAt]).changes > 0) return;
        const saved = active.get<{ body: string }>('SELECT body FROM receipts WHERE id = ?', [receipt.id]);
        const filled = saved && withFigures(saved.body, receipt.body);
        if (filled) active.run('UPDATE receipts SET body = ? WHERE id = ?', [filled, receipt.id]);
      },
      async transaction<T>(work: () => Promise<T>): Promise<T> {
        if (readonly) throw new Error('store is read-only');
        active.exec('BEGIN');
        try {
          const result = await work();
          active.exec('COMMIT');
          return result;
        } catch (error) {
          active.exec('ROLLBACK');
          throw error;
        }
      },
      async close() {
        try { await active.close(); }
        finally { await release?.(); }
      },
    };
  } catch (error) {
    await database?.close().catch(() => undefined);
    await release?.().catch(() => undefined);
    throw error;
  }
}

const digestTables = [
  { name: 'records', order: 'id' },
  { name: 'rawEvents', order: 'vendor, sourceFile, sourceOffset' },
  { name: 'cursors', order: 'sourceFile' },
  { name: 'receipts', order: 'id' },
  { name: 'quotaObservations', order: 'quotaObservationId' },
  { name: 'corrections', order: 'id' },
  { name: 'cursorBilledUsage', order: 'eventDigest' },
  { name: 'meta', order: 'key' },
] as const;

export function storeDigest(store: Store): string {
  const tableDigests = digestTables.map(({ name, order }) => {
    const rows = store.database.all<Record<string, SqlValue>>(`SELECT * FROM ${name} ORDER BY ${order}`);
    const serialized = rows.map((row) => JSON.stringify(row)).join('\n');
    return `${name}:${hashValue(serialized)}`;
  });
  return hashValue(tableDigests.join('\n'));
}

async function storeSizeBytes(file: string): Promise<number> {
  let size = 0;
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    try { size += (await stat(candidate)).size; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return size;
}

export async function inspectStore(storeOverride?: string): Promise<StoreInspection> {
  const file = storeFile(storeOverride);
  if (!(await storeExists(storeOverride))) {
    const available = await availableDriver();
    return { path: file, exists: false, schemaVersion: null, driver: available.driver,
      driverReason: `${available.reason}; no store yet`, wal: available.wal,
      integrityCheck: 'notChecked', integrityDetail: null, sizeBytes: 0 };
  }
  let store: Store;
  try { store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true }); }
  catch (error) {
    if (error instanceof Error && error.message.includes('schemaVersion must be a finite integer')) {
      const available = await availableDriver();
      return { path: file, exists: true, schemaVersion: null, driver: available.driver, driverReason: available.reason,
        wal: available.wal, integrityCheck: 'failed', integrityDetail: error.message, sizeBytes: await storeSizeBytes(file) };
    }
    throw error;
  }
  try {
    let integrityCheck: StoreInspection['integrityCheck'] = 'failed';
    let integrityDetail: string | null = null;
    try {
      const row = store.database.get<Record<string, SqlValue>>('PRAGMA quick_check');
      integrityDetail = row ? String(Object.values(row)[0] ?? 'no result') : 'no result';
      integrityCheck = integrityDetail === 'ok' ? 'ok' : 'failed';
    } catch (error) {
      integrityDetail = error instanceof Error ? error.message : 'integrity check failed';
    }
    return {
      path: file,
      exists: true,
      schemaVersion: store.schemaVersion,
      driver: store.database.driver,
      driverReason: store.database.loadReason,
      wal: store.database.wal,
      integrityCheck,
      integrityDetail,
      sizeBytes: await storeSizeBytes(file),
    };
  } finally {
    await store.close();
  }
}

export { LATEST_SCHEMA_VERSION as schemaVersion };
