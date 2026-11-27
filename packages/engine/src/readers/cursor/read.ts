import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CursorBilledUsageSpan, Store, StoreRecord } from '../../store/index.js';
import { compareReaderVersions, hashValue } from '../../store/index.js';
import { DataFolderCopyError } from '../../store/copies.js';
import { currentPlatformInput } from '../claude/detect.js';
import { cursorLocationTable } from './detect.js';
import { CURSOR_READER_VERSION, CURSOR_UNKNOWN_KIND, cursorLineDate, parseCursorLine } from './schema.js';
import { cursorRawEventEnvelope, safeCursorClientVersion, sanitizeCursorRawEventEnvelope } from './raw.js';
import { readCursorConversations, type CursorConversation, type CursorStoreReadOptions } from './store.js';

export interface CursorScanSummary {
  vendor: 'cursor';
  filesSeen: number;
  filesSkipped: number;
  recordsAdded: number;
  recordsUpdated: number;
  unknownEvents: number;
  unknownByKind: Record<string, number>;
  unparsedLines: number;
  cursorsAdvanced: number;
  filesReRead: number;
  versions: string[];
  readableHomes: number;
  earliestLogDate: string | null;
  earliestConversationDate: string | null;
  ambiguousTimes: number;
  conversations: number;
  conversationsWithoutTokens: number;
  joinedRecords: number;
  recordsSeenForJoin: number;
  joinRate: number;
  equalityMatches: number;
  failedCopies: number;
  billedUsage?: { first: string; last: string };
  billedUsageSpans?: CursorBilledUsageSpan[];
}

export interface CursorScanOptions { home?: string; storeReadOptions?: CursorStoreReadOptions }

const CURSOR_FINGERPRINTS_META_KEY = 'cursorLogFingerprints';
const CURSOR_FINGERPRINT_BYTES = 4096;

function cursorMetaSummary<T>(store: Store, key: string): Partial<T> {
  const value = store.database.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key])?.value;
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Partial<T> : {};
  } catch { return {}; }
}

function cursorLogFingerprints(store: Store): Record<string, string> {
  const value = store.database.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [CURSOR_FINGERPRINTS_META_KEY])?.value;
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

function cursorPrefixFingerprint(bytes: Buffer, byteOffset: number): string {
  return hashValue(bytes.subarray(0, Math.min(byteOffset, CURSOR_FINGERPRINT_BYTES)).toString('base64'));
}

function sanitizeStoredCursorClientVersions(store: Store): void {
  const events = store.database.all<{
    sourceFile: string;
    sourceOffset: number;
    sniffedVersion: string;
    envelope: string;
  }>("SELECT sourceFile, sourceOffset, sniffedVersion, envelope FROM rawEvents WHERE vendor = 'cursor'");
  const eventUpdates = events.map((event) => ({
    ...event,
    sniffedVersion: safeCursorClientVersion(event.sniffedVersion),
    envelope: sanitizeCursorRawEventEnvelope(event.envelope),
  })).filter((event, index) => event.sniffedVersion !== events[index]?.sniffedVersion
    || event.envelope !== events[index]?.envelope);
  const diagnostic = store.database.get<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'cursorDiagnosticSummary'",
  );
  let diagnosticValue: string | undefined;
  if (diagnostic) {
    try {
      const parsed = JSON.parse(diagnostic.value) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const summary = parsed as Record<string, unknown>;
        if (Array.isArray(summary.versions)) {
          const versions = [...new Set(summary.versions
            .filter((version): version is string => typeof version === 'string')
            .map(safeCursorClientVersion))].sort();
          const sanitized = JSON.stringify({ ...summary, versions });
          if (sanitized !== diagnostic.value) diagnosticValue = sanitized;
        }
      }
    } catch { /* A malformed diagnostic summary is replaced by the completed scan. */ }
  }
  if (eventUpdates.length === 0 && diagnosticValue === undefined) return;
  store.database.exec('PRAGMA secure_delete = ON');
  for (const event of eventUpdates) {
    store.database.run(`UPDATE rawEvents SET sniffedVersion = ?, envelope = ?
      WHERE vendor = 'cursor' AND sourceFile = ? AND sourceOffset = ?`,
    [event.sniffedVersion, event.envelope, event.sourceFile, event.sourceOffset]);
  }
  if (diagnosticValue !== undefined) {
    store.database.run("UPDATE meta SET value = ? WHERE key = 'cursorDiagnosticSummary'", [diagnosticValue]);
  }
}

function completeCursorCallLine(line: string, result: ReturnType<typeof parseCursorLine>): boolean {
  if (result.kind === 'ignore') return false;
  const brace = line.indexOf('{');
  if (brace < 0) return false;
  try { JSON.parse(line.slice(brace)); return true; }
  catch { return false; }
}

async function childDirectories(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(folder, entry.name));
}

async function cursorLogFiles(home: string): Promise<string[]> {
  let sessions: string[];
  try { sessions = await childDirectories(path.join(home, 'logs')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const windows = (await Promise.all(sessions.map(async (session) => {
    try { return await childDirectories(session); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }))).flat();
  const folders = windows.map((window) => path.join(window, 'exthost', 'anysphere.cursor-always-local'));
  const files = await Promise.all(folders.map(async (folder) => {
    try {
      return (await readdir(folder, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.log'))
        .map((entry) => path.join(folder, entry.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }));
  return files.flat().sort();
}

export async function scanCursor(store: Store, env: NodeJS.ProcessEnv = process.env, existingRecordIds?: ReadonlySet<string>,
  options: CursorScanOptions = {}): Promise<CursorScanSummary> {
  sanitizeStoredCursorClientVersions(store);
  const summary: CursorScanSummary = {
    vendor: 'cursor', filesSeen: 0, filesSkipped: 0, recordsAdded: 0, recordsUpdated: 0, unknownEvents: 0,
    unknownByKind: {}, unparsedLines: 0, cursorsAdvanced: 0, filesReRead: 0, versions: [], readableHomes: 0,
    earliestLogDate: null, earliestConversationDate: null, ambiguousTimes: 0, conversations: 0, conversationsWithoutTokens: 0,
    joinedRecords: 0, recordsSeenForJoin: 0, joinRate: 0, equalityMatches: 0, failedCopies: 0,
  };
  const roots = options.home ? [options.home] : cursorLocationTable(currentPlatformInput(env))
    .filter((row) => row.readByThisVersion).map((row) => row.path);
  const files: Array<{ home: string; file: string }> = [];
  const conversations: CursorConversation[] = [];
  for (const home of [...new Set(roots)]) {
    try {
      const details = await stat(home);
      if (!details.isDirectory()) continue;
      summary.readableHomes += 1;
      for (const file of await cursorLogFiles(home)) files.push({ home, file });
      const storeRead = await readCursorConversations(home, { ...options.storeReadOptions, dataFolder: path.dirname(store.path) });
      conversations.push(...storeRead.conversations);
      if (storeRead.failedCopy) summary.failedCopies += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (error instanceof DataFolderCopyError) throw error;
      throw new Error(`Cursor source cannot be read: ${home} (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`);
    }
  }
  const versions = new Set<string>();
  const usedTokens = new Map<string, number>();
  const windowSessions = new Map<string, string>();
  const preexisting = existingRecordIds ?? new Set(store.records().map((record) => record.id));
  const updatedIds = new Set<string>();
  const fingerprints = cursorLogFingerprints(store);
  for (const { home, file } of files.sort((left, right) => left.file.localeCompare(right.file))) {
    summary.filesSeen += 1;
    let details: Awaited<ReturnType<typeof stat>>;
    let bytes: Buffer;
    try { details = await stat(file); bytes = await readFile(file); }
    catch { summary.filesSkipped += 1; continue; }
    const allText = bytes.toString('utf8');
    const relativeFile = path.relative(path.join(home, 'logs'), file).split(path.sep).join('/');
    const windowFolder = relativeFile.split('/').slice(0, 2).join('/');
    const sourceFile = hashValue(file);
    windowSessions.set(sourceFile, `cursor:window:${hashValue(windowFolder)}`);
    for (const line of allText.split('\n')) {
      const date = cursorLineDate(line);
      if (date && (!summary.earliestLogDate || date < summary.earliestLogDate)) summary.earliestLogDate = date;
      const brace = line.indexOf('{');
      if (brace >= 0) {
        try {
          const parsed = JSON.parse(line.slice(brace)) as { metadata?: { client_version?: unknown; usedTokens?: unknown } };
          if (parsed.metadata && 'client_version' in parsed.metadata) {
            versions.add(safeCursorClientVersion(parsed.metadata.client_version));
          }
          if (typeof parsed.metadata?.usedTokens === 'string' && /^\d+$/.test(parsed.metadata.usedTokens)) {
            const value = Number(parsed.metadata.usedTokens);
            if (Number.isSafeInteger(value)) usedTokens.set(`cursor:log:${hashValue(relativeFile)}:${hashValue(line)}`, value);
          }
        } catch { /* malformed token candidates are counted only when their cursor reaches them */ }
      }
      const diagnostic = parseCursorLine(line, { machineId: store.machineId, relativeFile, sourceFile, sourceOffset: 0 });
      if (diagnostic.kind === 'record' && diagnostic.ambiguous) summary.ambiguousTimes += 1;
    }
    const cursor = store.getCursor(sourceFile);
    const olderReader = Boolean(cursor && compareReaderVersions(CURSOR_READER_VERSION, cursor.readerVersion) > 0);
    const prefixChanged = Boolean(cursor && cursor.byteOffset > 0
      && fingerprints[sourceFile] !== cursorPrefixFingerprint(bytes, cursor.byteOffset));
    const reset = Boolean(cursor && (details.size < cursor.size || details.mtimeMs < cursor.mtime || olderReader || prefixChanged));
    if (reset) summary.filesReRead += 1;
    const start = reset ? 0 : cursor?.byteOffset ?? 0;
    const chunk = bytes.subarray(start);
    let relative = 0;
    let consumed = 0;
    while (relative < chunk.length) {
      const lf = chunk.indexOf(10, relative);
      const finalWithoutLf = lf === -1;
      const end = finalWithoutLf ? chunk.length : lf;
      const lineBytes = chunk.subarray(relative, end);
      const cleaned = lineBytes.at(-1) === 13 ? lineBytes.subarray(0, -1) : lineBytes;
      const line = cleaned.toString('utf8');
      const result = line.length > 0
        ? parseCursorLine(line, { machineId: store.machineId, relativeFile, sourceFile, sourceOffset: start + relative })
        : undefined;
      if (finalWithoutLf && (!result || !completeCursorCallLine(line, result))) break;
      if (result) {
        if (result.version && result.version !== 'unknown') versions.add(result.version);
        if (result.kind === 'unknown') {
          summary.unknownEvents += 1;
          summary.unknownByKind[CURSOR_UNKNOWN_KIND] = (summary.unknownByKind[CURSOR_UNKNOWN_KIND] ?? 0) + 1;
          store.insertRawEvent({
            vendor: 'cursor', sourceFile, sourceOffset: start + relative, sniffedVersion: result.version,
            readerVersion: CURSOR_READER_VERSION, eventKind: CURSOR_UNKNOWN_KIND, becameRecord: false,
            envelope: JSON.stringify(cursorRawEventEnvelope(line, relativeFile)),
          });
        } else if (result.kind === 'record') {
          const write = store.upsertRecord(result.record);
          if (write === 'added') summary.recordsAdded += 1;
          if (write === 'updated' && preexisting.has(result.record.id) && !updatedIds.has(result.record.id)) {
            summary.recordsUpdated += 1;
            updatedIds.add(result.record.id);
          }
        }
      }
      relative = finalWithoutLf ? chunk.length : end + 1;
      consumed = relative;
    }
    const byteOffset = start + consumed;
    store.putCursor({ sourceFile, size: details.size, mtime: details.mtimeMs, byteOffset, readerVersion: CURSOR_READER_VERSION });
    fingerprints[sourceFile] = cursorPrefixFingerprint(bytes, byteOffset);
    if (!cursor || byteOffset !== cursor.byteOffset) summary.cursorsAdvanced += 1;
  }
  store.database.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)',
    [CURSOR_FINGERPRINTS_META_KEY, JSON.stringify(fingerprints)]);
  if (summary.failedCopies === 0) {
    summary.conversations = conversations.length;
    summary.earliestConversationDate = conversations[0]?.createdAt.slice(0, 10) ?? null;
    const joinedSessions = new Set<string>();
    const lastJoined = new Map<string, { at: string; usedTokens?: number }>();
    // Only this vendor's rows, in records()'s own order: loading every record in the store here cost a whole scan
    // about 250 MiB on a heavy user's store to join a handful of Cursor records.
    const records = store.database.all<StoreRecord>("SELECT * FROM records WHERE vendor = 'cursor' ORDER BY at, id")
      .filter((record) => windowSessions.has(record.sourceFile));
    for (const record of records) {
      const candidates = conversations.filter((conversation) => record.at >= conversation.createdAt && record.at <= conversation.lastActivityAt);
      const sessionId = candidates.length === 1 ? (candidates[0] as CursorConversation).sessionId : windowSessions.get(record.sourceFile) as string;
      if (record.sessionId !== sessionId) store.database.run('UPDATE records SET sessionId = ? WHERE id = ?', [sessionId, record.id]);
      summary.recordsSeenForJoin += 1;
      if (candidates.length === 1) {
        summary.joinedRecords += 1;
        joinedSessions.add(sessionId);
        const current = lastJoined.get(sessionId);
        if (!current || record.at > current.at) {
          const used = usedTokens.get(record.id);
          lastJoined.set(sessionId, used === undefined ? { at: record.at } : { at: record.at, usedTokens: used });
        }
      }
    }
    summary.joinRate = summary.recordsSeenForJoin === 0 ? 0 : summary.joinedRecords / summary.recordsSeenForJoin;
    summary.conversationsWithoutTokens = conversations.filter((conversation) => !joinedSessions.has(conversation.sessionId)).length;
    summary.equalityMatches = conversations.filter((conversation) => {
      const last = lastJoined.get(conversation.sessionId);
      return last?.usedTokens !== undefined && conversation.contextTokensUsed !== null
        && last.usedTokens === conversation.contextTokensUsed;
    }).length;
    store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorCoverageSummary', ?)", [JSON.stringify({
      conversations: summary.conversations,
      earliestConversationDate: summary.earliestConversationDate,
      earliestLogDate: summary.earliestLogDate,
      recordsSeenForJoin: summary.recordsSeenForJoin,
    })]);
  } else {
    const previousJoin = cursorMetaSummary<CursorScanSummary>(store, 'cursorJoinSummary');
    const previousCoverage = cursorMetaSummary<CursorScanSummary>(store, 'cursorCoverageSummary');
    summary.conversations = previousJoin.conversations ?? 0;
    summary.conversationsWithoutTokens = previousJoin.conversationsWithoutTokens ?? 0;
    summary.joinedRecords = previousJoin.joinedRecords ?? 0;
    summary.recordsSeenForJoin = previousJoin.recordsSeenForJoin ?? 0;
    summary.joinRate = summary.recordsSeenForJoin === 0 ? 0 : summary.joinedRecords / summary.recordsSeenForJoin;
    summary.equalityMatches = previousJoin.equalityMatches ?? 0;
    summary.earliestConversationDate = previousCoverage.earliestConversationDate ?? null;
    summary.earliestLogDate = previousCoverage.earliestLogDate ?? summary.earliestLogDate;
  }
  store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorJoinSummary', ?)", [JSON.stringify({
    conversations: summary.conversations,
    conversationsWithoutTokens: summary.conversationsWithoutTokens,
    joinedRecords: summary.joinedRecords,
    recordsSeenForJoin: summary.recordsSeenForJoin,
    equalityMatches: summary.equalityMatches,
    failedCopies: summary.failedCopies,
  })]);
  const billedUsageSpans = store.cursorBilledUsageSpans();
  const billedUsage = store.cursorBilledUsageBounds();
  if (billedUsage) summary.billedUsage = billedUsage;
  if (billedUsageSpans.length > 0) summary.billedUsageSpans = billedUsageSpans;
  summary.versions = [...versions].sort();
  store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorDiagnosticSummary', ?)", [JSON.stringify({
    versions: summary.versions,
    ambiguousTimes: summary.ambiguousTimes,
  })]);
  return summary;
}
