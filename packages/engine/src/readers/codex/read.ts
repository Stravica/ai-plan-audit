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
  newCodexFileState, projectCodexEnvelope, takeRunningTotal, usageFigures, type CodexFileState, type JsonObject, type RunningTotalLine } from './schema.js';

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

async function readDatabaseTiers(root: string, dataFolder: string): Promise<{ tiers: Array<[string, StoreRecord['tier']]>; failedCopy: boolean }> {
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

interface CarriedState { state: CodexFileState; versions: Set<string>; waiting: QuotaObservation[] }

// A grown file's lines before the saved position give the state the new lines need. Only that state is kept: nothing is
// counted or stored for a line an earlier scan read.
async function carriedState(handle: FileHandle, end: number, buffer: Buffer, machineId: string,
  databaseTiers: ReadonlyMap<string, StoreRecord['tier']>): Promise<CarriedState> {
  const state = newCodexFileState(); const versions = new Set<string>();
  let waiting: QuotaObservation[] = [];
  await forEachLine(handle, 0, buffer, (line, offset) => {
    if (offset >= end) return;
    let event: unknown;
    try { event = JSON.parse(line.toString('utf8')); } catch { return; }
    const kind = codexKind(event);
    applyCodexStateLine(state, codexStateLine(event, kind), databaseTiers);
    if (kind === 'session_meta') { versions.add(codexVersion(event)); if (state.accountId) waiting = []; }
    if (kind === 'token_usage_record') state.hasPerResponse = true;
    if (kind === 'event_msg/token_count') {
      const info = asObject(asObject(asObject(event)?.payload)?.info); const total = asObject(info?.total_token_usage);
      if (total) takeRunningTotal(state, total, asObject(info?.last_token_usage), offset);
      if (!state.accountId) waiting.push(...codexQuotaObservations(event, { machineId, accountId: null, model: state.model }));
    }
  });
  return { state, versions, waiting };
}

// One response can be logged on two lines, a running total and then a per-response record. Where a scan ended between them,
// the running total is a stored row; the record counts the same response, so that row goes.
function removeCountedTotal(store: Store, sourceFile: string, line: RunningTotalLine, usage: JsonObject): void {
  if (!line.last || usageFigures(line.last) !== usageFigures(usage)) return;
  const id = `codex:delta:${line.sessionId}:${hashValue(JSON.stringify(line.total))}`;
  const row = store.database.get<{ sourceOffset: number }>('SELECT sourceOffset FROM records WHERE id = ? AND machineId = ? AND sourceFile = ?',
    [id, store.machineId, sourceFile]);
  if (!row) return;
  store.removeRecord(id);
  store.markNotRecord({ vendor: 'codex', sourceFile, sourceOffset: row.sourceOffset });
}

export async function scanCodex(store: Store, env: NodeJS.ProcessEnv = process.env, existingRecordIds?: ReadonlySet<string>): Promise<CodexScanSummary> {
  const summary: CodexScanSummary = { vendor: 'codex', filesSeen: 0, filesSkipped: 0, recordsAdded: 0, recordsUpdated: 0, unknownEvents: 0,
    unknownByKind: {}, unparsedLines: 0, cursorsAdvanced: 0, filesReRead: 0, versions: [], busyLogs: 0, readableHomes: 0 };
  const roots = codexLocationTable(currentPlatformInput(env)).filter((row) => row.readByThisVersion).map((row) => row.path);
  const versions = new Set<string>();
  const preexisting = existingRecordIds ?? new Set(store.records().map((record) => record.id));
  const updatedIds = new Set<string>();
  const databaseTiers = new Map<string, StoreRecord['tier']>();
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
  const repair = (): void => {
    for (const id of repairCodexRows(store, databaseTiers)) { summary.recordsUpdated += 1; updatedIds.add(id); }
  };
  repair();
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
      if (archive && cursor && !olderReader && cursor.size === details.size && cursor.mtime === details.mtimeMs) continue;
      let bytes: Buffer | undefined;
      try { bytes = compressed ? decompressZstd(compressed) : undefined; } catch { summary.filesSkipped += 1; continue; }
      reset = archive || Boolean(cursor && (details.size < cursor.size || details.mtimeMs < cursor.mtime || olderReader));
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
    const state = carried?.state ?? newCodexFileState();
    const waiting = carried?.waiting ?? [];
    let firstPerResponse = !state.hasPerResponse;
    state.hasPerResponse ||= events.some(({ event }) => codexKind(event) === 'token_usage_record');
    const pendingObservations: QuotaObservation[] = [];
    for (const { event, offset } of events) {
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
        const version = codexVersion(event); versions.add(version); carried?.versions.add(version);
      }
      const context = { machineId: store.machineId, sourceFile, sourceOffset: offset, sessionId: state.sessionId,
        parentSessionId: state.parentSessionId, projectKey: state.projectKey, accountId: state.accountId, model: state.model, tier: state.tier };
      let record;
      if (kind === 'token_usage_record') {
        const usage = asObject(payload.usage) ?? {};
        record = codexRecord(usage, event, context);
        if (record && firstPerResponse && state.turnTotal) removeCountedTotal(store, sourceFile, state.turnTotal, usage);
        firstPerResponse = false;
      }
      if (kind === 'event_msg/token_count') {
        const info = asObject(payload.info); const total = asObject(info?.total_token_usage);
        const usage = total && takeRunningTotal(state, total, asObject(info?.last_token_usage), offset);
        if (usage && !state.hasPerResponse) record = codexRecord(usage, event, context, hashValue(JSON.stringify(total)));
      }
      if (record) {
        const result = store.upsertRecord(record);
        if (result === 'added') summary.recordsAdded += 1;
        if (result === 'updated' && preexisting.has(record.id) && !updatedIds.has(record.id)) {
          summary.recordsUpdated += 1;
          updatedIds.add(record.id);
        }
      }
      for (const observation of codexQuotaObservations(event, { machineId: store.machineId, accountId: state.accountId, model: state.model })) {
        if (state.accountId) store.insertQuotaObservation(observation); else pendingObservations.push(observation);
      }
      if (!knownCodexKind(kind)) { summary.unknownEvents += 1; summary.unknownByKind[kind] = (summary.unknownByKind[kind] ?? 0) + 1; }
      store.insertRawEvent({ vendor: 'codex', sourceFile, sourceOffset: offset, sniffedVersion: [...(carried?.versions.size ? carried.versions : versions)].at(-1) ?? 'unknown',
        readerVersion: CODEX_READER_VERSION, eventKind: kind, becameRecord: Boolean(record), envelope: JSON.stringify(projectCodexEnvelope(event)) });
    }
    for (const observation of pendingObservations) store.insertQuotaObservation(observation);
    const byteOffset = archive ? details.size : start + usableLength;
    store.putCursor({ sourceFile, size: details.size, mtime: details.mtimeMs, byteOffset, readerVersion: CODEX_READER_VERSION });
    if (!cursor || byteOffset !== cursor.byteOffset) summary.cursorsAdvanced += 1;
  }
  repair();
  summary.versions = [...versions].sort();
  store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('codexBusyLogs', ?)", [String(summary.busyLogs)]);
  return summary;
}
