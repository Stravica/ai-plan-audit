import { open, readFile, readdir, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { QuotaObservation, Store, StoreRecord } from '../../store/index.js';
import { compareReaderVersions, hashValue } from '../../store/index.js';
import { codexQuotaObservations, makeQuotaObservation } from '../../quota/index.js';
import { DataFolderCopyError, startVendorCopy } from '../../store/copies.js';
import { openDatabase } from '../../store/database.js';
import { currentPlatformInput } from '../claude/detect.js';
import { FileReadError, forEachLine, READ_CHUNK_BYTES } from '../lines.js';
import { codexLocationTable } from './detect.js';
import { repairCodexRows } from './repair.js';
import { applyCodexStateLine, asObject, CODEX_READER_VERSION, codexKind, codexRecord, codexStateLine, codexVersion, knownCodexKind, mapTier,
  newCodexFileState, projectCodexEnvelope, sameResponse, takeRunningTotal, type CodexFileState, type CodexTier, type CodexTiers, type JsonObject, type RunningTotalLine } from './schema.js';
import { filesWithLostRows, mendCacheWrites } from './stored.js';

export interface CodexScanSummary {
  vendor: 'codex'; filesSeen: number; filesSkipped: number; recordsAdded: number; recordsUpdated: number; unknownEvents: number;
  unknownByKind: Record<string, number>; unparsedLines: number; cursorsAdvanced: number; filesReRead: number;
  versions: string[]; busyLogs: number; readableHomes: number;
}

export function decompressZstd(bytes: Buffer): Buffer { return zstdDecompressSync(bytes); }

async function rolloutFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) return rolloutFiles(target);
    return entry.isFile() && /^rollout-.*\.jsonl(?:\.zst)?$/.test(entry.name) ? [target] : [];
  }));
  return nested.flat();
}

interface FileSnapshot {
  exists: boolean;
  size: number;
  mtimeMs: number;
}

const snapshot = async (file: string): Promise<FileSnapshot> => {
  try {
    const details = await stat(file);
    return { exists: true, size: details.size, mtimeMs: details.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, size: 0, mtimeMs: 0 };
    throw error;
  }
};

const sameSnapshot = (left: FileSnapshot[], right: FileSnapshot[]): boolean =>
  left.every((item, index) => item.exists === right[index]?.exists
    && item.size === right[index]?.size && item.mtimeMs === right[index]?.mtimeMs);

async function readDatabaseTiers(root: string, dataFolder: string): Promise<{ tiers: Array<[string, CodexTier]>; failedCopy: boolean }> {
  const source = path.join(root, 'logs_2.sqlite');
  const sourceFiles = [source, `${source}-wal`, `${source}-shm`];
  if (!(await snapshot(source)).exists) return { tiers: [], failedCopy: false };
  const run = await startVendorCopy(dataFolder);
  const target = path.join(run.folder, 'logs_2.sqlite');
  try {
    let copied = false;
    let copiedWithWal = false;
    for (let attempt = 0; attempt < 2 && !copied; attempt += 1) {
      await run.clear();
      try {
        const before = await Promise.all(sourceFiles.map(snapshot));
        for (let index = 0; index < sourceFiles.length; index += 1) {
          if (before[index]?.exists) await run.copy(sourceFiles[index] as string, `${target}${['', '-wal', '-shm'][index]}`);
        }
        const after = await Promise.all(sourceFiles.map(snapshot));
        copied = sameSnapshot(before, after);
        if (copied) copiedWithWal = before[1]?.exists ?? false;
      } catch (error) {
        if (error instanceof DataFolderCopyError) throw error;
        copied = false;
      }
    }
    if (!copied) return { tiers: [], failedCopy: true };
    let database: Awaited<ReturnType<typeof openDatabase>> | undefined;
    try {
      database = await openDatabase({ file: target, readonly: true });
      if (copiedWithWal && database.driver === 'sql.js') return { tiers: [], failedCopy: true };
      const check = database.get<Record<string, unknown>>('PRAGMA quick_check');
      if (String(Object.values(check ?? {})[0] ?? '') !== 'ok') return { tiers: [], failedCopy: true };
      const columns = database.all<{ name: string }>('PRAGMA table_info(logs)').map((row) => row.name);
      if (!columns.includes('thread_id') || !columns.includes('service_tier')) return { tiers: [], failedCopy: false };
      return {
        tiers: database.all<{ thread_id: string; service_tier: string }>(
          'SELECT thread_id, service_tier FROM logs WHERE service_tier IS NOT NULL',
        ).map((row) => [row.thread_id, mapTier(row.service_tier)]),
        failedCopy: false,
      };
    } finally {
      await database?.close();
    }
  } finally {
    await run.release();
  }
}

interface CarriedState { state: CodexFileState; version: string | undefined; waiting: QuotaObservation[] }

// A grown file's lines before the saved position give the state the new lines need. Only that state is kept: nothing is
// counted or stored for a line an earlier scan read.
async function carriedState(handle: FileHandle, end: number, buffer: Buffer, machineId: string,
  databaseTiers: CodexTiers): Promise<CarriedState> {
  const state = newCodexFileState(); let version: string | undefined;
  let waiting: QuotaObservation[] = [];
  await forEachLine(handle, 0, buffer, (line, offset) => {
    if (offset >= end) return;
    let event: unknown;
    try { event = JSON.parse(line.toString('utf8')); } catch { return; }
    const kind = codexKind(event);
    applyCodexStateLine(state, codexStateLine(event, kind), databaseTiers);
    if (kind === 'session_meta') { version = codexVersion(event); if (state.accountId) waiting = []; }
    if (kind === 'token_usage_record') state.hasPerResponse = true;
    if (kind === 'event_msg/token_count') {
      const info = asObject(asObject(asObject(event)?.payload)?.info); const total = asObject(info?.total_token_usage);
      if (total && !state.hasPerResponse) takeRunningTotal(state, total, asObject(info?.last_token_usage), offset);
      if (!state.accountId) waiting.push(...codexQuotaObservations(event, { machineId, accountId: null, model: state.model }));
    }
  });
  return { state, version, waiting };
}

export const totalRecordId = (line: RunningTotalLine): string => `codex:delta:${line.sessionId}:${line.key}`;

// One response can be logged on two lines, a running total and then a per-response record. Where a scan ended between them,
// the running total is a stored row; the record counts the same response, so that row goes. A file can have moved since,
// so the row can stand under the file's old name. Returns the id of the row gone.
export function removeCountedTotal(store: Store, sourceFile: string, line: RunningTotalLine, usage: JsonObject): string | undefined {
  if (!sameResponse(line, usage)) return undefined;
  const id = totalRecordId(line);
  const row = store.database.get<{ sourceFile: string; sourceOffset: number }>('SELECT sourceFile, sourceOffset FROM records WHERE id = ? AND machineId = ?',
    [id, store.machineId]);
  if (!row) return undefined;
  store.removeRecord(id);
  store.markNotRecord({ vendor: 'codex', sourceFile: row.sourceFile, sourceOffset: row.sourceOffset });
  store.markNotRecord({ vendor: 'codex', sourceFile, sourceOffset: line.offset });
  return id;
}

// An earlier build let a later line with the same running total take the row of the first one, with its time and its
// figures. The first line, read from the file again, takes its row back. A row that is right is never removed here.
function removeLaterTotal(store: Store, record: StoreRecord): boolean {
  const row = store.database.get<StoreRecord>('SELECT * FROM records WHERE id = ? AND machineId = ?', [record.id, store.machineId]);
  if (!row) return false;
  const sameFile = row.sourceFile === record.sourceFile;
  const later = row.at > record.at || (row.at === record.at && sameFile && row.sourceOffset > record.sourceOffset);
  const same = row.inputTokens === record.inputTokens && row.cacheReadTokens === record.cacheReadTokens && row.outputTokens === record.outputTokens;
  if (!later || (same && !sameFile)) return false;
  store.removeRecord(record.id);
  return true;
}

// The one repair of this reader's stored rows, and the files it has still to read again: the mark is there once a scan
// looked. A file that is gone or cannot be read stays on the list, which costs a scan nothing.
const MEND_KEY = 'codexFilesToReadAgain';

function filesToReadAgain(store: Store): Set<string> | undefined {
  const mark = store.database.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [MEND_KEY])?.value;
  return mark === undefined ? undefined : new Set(JSON.parse(mark) as string[]);
}

const putFilesToReadAgain = (store: Store, files: ReadonlySet<string>): void => {
  store.database.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [MEND_KEY, JSON.stringify([...files])]);
};

export async function scanCodex(store: Store, env: NodeJS.ProcessEnv = process.env, existingRecordIds?: ReadonlySet<string>): Promise<CodexScanSummary> {
  const summary: CodexScanSummary = { vendor: 'codex', filesSeen: 0, filesSkipped: 0, recordsAdded: 0, recordsUpdated: 0, unknownEvents: 0,
    unknownByKind: {}, unparsedLines: 0, cursorsAdvanced: 0, filesReRead: 0, versions: [], busyLogs: 0, readableHomes: 0 };
  const roots = codexLocationTable(currentPlatformInput(env)).filter((row) => row.readByThisVersion).map((row) => row.path);
  const versions = new Set<string>();
  const preexisting = existingRecordIds ?? new Set(store.records().map((record) => record.id));
  const updatedIds = new Set<string>();
  const databaseTiers = new Map<string, CodexTier>();
  const indexedSessionIds = new Set<string>();
  const files: string[] = [];
  for (const root of roots) {
    try {
      const found: string[] = [];
      let rootExists = false;
      for (const folder of ['sessions', 'archived_sessions']) {
        try { found.push(...await rolloutFiles(path.join(root, folder))); rootExists = true; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      files.push(...found); if (rootExists) summary.readableHomes += 1;
      try {
        const indexBytes = await readFile(path.join(root, 'session_index.jsonl'), 'utf8');
        for (const line of indexBytes.split('\n')) {
          const match = /"id"\s*:\s*"([^"]+)"/.exec(line);
          if (match?.[1]) indexedSessionIds.add(match[1]);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') summary.filesSkipped += 1; }
      try {
        const result = await readDatabaseTiers(root, path.dirname(store.path));
        if (result.failedCopy) summary.busyLogs += 1;
        else for (const [threadId, tier] of result.tiers) databaseTiers.set(threadId, tier);
      } catch (error) {
        if (error instanceof DataFolderCopyError) throw error;
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (code.includes('BUSY') || code.includes('LOCKED')) summary.busyLogs += 1;
        else if (code !== 'ENOENT') summary.filesSkipped += 1;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (error instanceof DataFolderCopyError) throw error;
      throw new Error(`Codex source cannot be read: ${root} (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`);
    }
  }
  // Before the files are read, so the right row of a moved file is a repaired one and not a new one. Again after them, for a
  // wrong row that only a line of this scan can place.
  const countUpdated = (id: string): void => { if (!updatedIds.has(id)) { summary.recordsUpdated += 1; updatedIds.add(id); } };
  const repair = (): void => { repairCodexRows(store, databaseTiers).forEach(countUpdated); };
  repair();
  let readAgain = filesToReadAgain(store);
  if (!readAgain) {
    mendCacheWrites(store).forEach(countUpdated);
    readAgain = new Set(filesWithLostRows(store));
    putFilesToReadAgain(store, readAgain);
  }
  const listed = readAgain.size;
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  for (const file of [...new Set(files)].sort()) {
    summary.filesSeen += 1;
    const sourceFile = hashValue(file);
    const archive = file.endsWith('.zst');
    let details: Awaited<ReturnType<typeof stat>>; let compressed: Buffer | undefined; let handle: FileHandle | undefined;
    try {
      details = await stat(file);
      if (archive) compressed = await readFile(file); else handle = await open(file, 'r');
    } catch { summary.filesSkipped += 1; continue; }
    let cursor: ReturnType<Store['getCursor']> = undefined;
    let reset = false;
    let start = 0;
    // A file on the list is read once more from its start. Its lines before this position are stored already: of those,
    // only a row that was lost is written.
    let storedUntil = 0;
    const events: Array<{ event: unknown; offset: number }> = [];
    let relative = 0;
    // Only LF-terminated lines are read; each is decoded on its own (one string of a whole file was an external
    // copy in malloc). Offsets advance by each decoded line's UTF-8 length, as they did when the whole text was split.
    const addLine = (line: string): void => {
      const rawLength = Buffer.byteLength(line) + 1;
      const cleaned = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (cleaned) {
        try { events.push({ event: JSON.parse(cleaned), offset: start + relative }); }
        catch {
          if (start + relative < storedUntil) { relative += rawLength; return; }
          summary.unparsedLines += 1;
          store.insertRawEvent({ vendor: 'codex', sourceFile, sourceOffset: start + relative, sniffedVersion: 'unknown',
            readerVersion: CODEX_READER_VERSION, eventKind: 'unknown', becameRecord: false, envelope: JSON.stringify(projectCodexEnvelope(undefined, true)) });
        }
      }
      relative += rawLength;
    };
    let usableLength = 0;
    let readFailed = false;
    let carried: CarriedState | undefined;
    try {
      cursor = store.getCursor(sourceFile);
      const olderReader = Boolean(cursor && compareReaderVersions(CODEX_READER_VERSION, cursor.readerVersion) > 0);
      const unchangedArchive = Boolean(archive && cursor && !olderReader && cursor.size === details.size && cursor.mtime === details.mtimeMs);
      if (unchangedArchive && !readAgain.has(sourceFile)) continue;
      let bytes: Buffer | undefined;
      try { bytes = compressed ? decompressZstd(compressed) : undefined; } catch { summary.filesSkipped += 1; continue; }
      reset = archive || Boolean(cursor && (details.size < cursor.size || details.mtimeMs < cursor.mtime || olderReader));
      if (cursor && readAgain.has(sourceFile)) {
        storedUntil = unchangedArchive ? Number.MAX_SAFE_INTEGER : reset ? 0 : cursor.byteOffset;
        reset = true;
      }
      start = reset ? 0 : cursor?.byteOffset ?? 0;
      if (bytes) {
        const chunk = bytes.subarray(start);
        const complete = chunk.lastIndexOf(10);
        usableLength = complete + 1;
        for (let from = 0; from < usableLength;) {
          const lf = chunk.indexOf(10, from);
          addLine(chunk.toString('utf8', from, lf));
          from = lf + 1;
        }
      } else if (handle) {
        await forEachLine(handle, start, buffer, (line, offset) => {
          addLine(line.toString('utf8'));
          usableLength = offset + line.length + 1 - start;
        });
        if (start > 0 && events.length > 0) carried = await carriedState(handle, start, buffer, store.machineId, databaseTiers);
      }
    } catch (error) {
      // A read that fails part-way skips the file and keeps its cursor, as a failed whole read did. Events are written
      // only after the read, so nothing of the file is kept but a raw event for any unparsable line already read.
      if (!(error instanceof FileReadError)) throw error;
      readFailed = true;
    } finally {
      await handle?.close();
    }
    if (readFailed) { summary.filesSkipped += 1; continue; }
    if (reset && cursor) summary.filesReRead += 1;
    readAgain.delete(sourceFile);
    const state = carried?.state ?? newCodexFileState();
    const waiting = carried?.waiting ?? [];
    // The version of the file itself: the one its lines before this part name, or the first one named in it.
    let fileVersion = carried?.version ?? events.map(({ event }) => codexKind(event) === 'session_meta' ? codexVersion(event) : undefined)
      .find((version) => version !== undefined) ?? 'unknown';
    let lastTotalAdded: string | undefined;
    const pendingObservations: QuotaObservation[] = [];
    for (const { event, offset } of events) {
      const stored = offset < storedUntil;
      const value = asObject(event) ?? {}; const payload = asObject(value.payload) ?? {}; const kind = codexKind(event);
      applyCodexStateLine(state, codexStateLine(event, kind), databaseTiers);
      if (kind === 'session_meta') {
        if (state.accountId) {
          for (const pending of [...waiting.splice(0), ...pendingObservations.splice(0)]) {
            store.insertQuotaObservation(makeQuotaObservation({ vendor: pending.vendor, machineId: pending.machineId, accountId: state.accountId,
              windowLabel: pending.windowLabel, windowMinutes: pending.windowMinutes, usedPercent: pending.usedPercent,
              resetsAt: pending.resetsAt, observedAt: pending.observedAt, scope: pending.scope, source: pending.source }));
          }
        }
        fileVersion = codexVersion(event); versions.add(fileVersion);
      }
      const context = { machineId: store.machineId, sourceFile, sourceOffset: offset, sessionId: state.sessionId,
        parentSessionId: state.parentSessionId, projectKey: state.projectKey, accountId: state.accountId, model: state.model, tier: state.tier, tierName: state.tierName };
      let record;
      let added = false;
      if (kind === 'token_usage_record') {
        const usage = asObject(payload.usage) ?? {};
        record = codexRecord(usage, event, context);
        const gone = record && !state.hasPerResponse && state.turnTotal ? removeCountedTotal(store, sourceFile, state.turnTotal, usage) : undefined;
        // Only a row that this scan added, from this file or from another copy of it, comes off the count of added rows.
        if (gone !== undefined && !updatedIds.has(gone) && (gone === lastTotalAdded || !preexisting.has(gone))) summary.recordsAdded -= 1;
        state.hasPerResponse = true;
      }
      if (kind === 'event_msg/token_count') {
        const info = asObject(payload.info); const total = asObject(info?.total_token_usage);
        // Running totals count up to the file's first per-response record; from there on each response has its own.
        const taken = total && !state.hasPerResponse ? takeRunningTotal(state, total, asObject(info?.last_token_usage), offset) : undefined;
        if (taken) record = codexRecord(taken.usage, event, context, taken.key);
        if (record && removeLaterTotal(store, record)) countUpdated(record.id);
        if (stored && total && !record) store.markNotRecord({ vendor: 'codex', sourceFile, sourceOffset: offset });
      }
      if (record) {
        const result = store.upsertRecord(record);
        added = result === 'added';
        if (added && !updatedIds.has(record.id)) {
          summary.recordsAdded += 1;
          if (kind === 'event_msg/token_count') lastTotalAdded = record.id;
        }
        if (result === 'updated' && preexisting.has(record.id) && !updatedIds.has(record.id)) {
          summary.recordsUpdated += 1;
          updatedIds.add(record.id);
        }
      }
      if (stored) {
        if (added) store.database.run("UPDATE rawEvents SET becameRecord = 1 WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset = ?", [sourceFile, offset]);
        continue;
      }
      for (const observation of codexQuotaObservations(event, { machineId: store.machineId, accountId: state.accountId, model: state.model })) {
        if (state.accountId) store.insertQuotaObservation(observation); else pendingObservations.push(observation);
      }
      if (!knownCodexKind(kind)) { summary.unknownEvents += 1; summary.unknownByKind[kind] = (summary.unknownByKind[kind] ?? 0) + 1; }
      store.insertRawEvent({ vendor: 'codex', sourceFile, sourceOffset: offset, sniffedVersion: fileVersion,
        readerVersion: CODEX_READER_VERSION, eventKind: kind, becameRecord: Boolean(record), envelope: JSON.stringify(projectCodexEnvelope(event)) });
    }
    for (const observation of pendingObservations) store.insertQuotaObservation(observation);
    const byteOffset = archive ? details.size : start + usableLength;
    store.putCursor({ sourceFile, size: details.size, mtime: details.mtimeMs, byteOffset, readerVersion: CODEX_READER_VERSION });
    if (!cursor || byteOffset !== cursor.byteOffset) summary.cursorsAdvanced += 1;
  }
  if (readAgain.size !== listed) putFilesToReadAgain(store, readAgain);
  repair();
  summary.versions = [...versions].sort();
  store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('codexBusyLogs', ?)", [String(summary.busyLogs)]);
  return summary;
}
