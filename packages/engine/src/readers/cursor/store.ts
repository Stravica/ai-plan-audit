import { stat } from 'node:fs/promises';
import path from 'node:path';
import { DataFolderCopyError, startVendorCopy } from '../../store/copies.js';
import { openDatabase, type Database } from '../../store/database.js';
import { hashValue } from '../../store/index.js';

interface FileSnapshot {
  exists: boolean;
  size: number;
  mtimeMs: number;
}

interface ConversationParts {
  composerId: string;
  createdAt?: number;
  lastUpdatedAt?: number;
  checkpointAt?: number;
  lastMessageAt?: number;
  model?: string;
  contextTokensUsed?: number;
}

export interface CursorConversation {
  sessionId: string;
  createdAt: string;
  lastActivityAt: string;
  model: string | null;
  contextTokensUsed: number | null;
}

export interface CursorStoreReadOptions {
  /** The tool's own data folder; the copy is made in its vendor-copies sub-folder. */
  dataFolder?: string;
  onDatabaseOpen?: (file: string) => void;
  afterCopyAttempt?: (attempt: number) => Promise<void>;
}

export interface CursorStoreReadResult {
  conversations: CursorConversation[];
  failedCopy: boolean;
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

const numberValue = (value: unknown): number | undefined => {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};

const textValue = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;

const instantValue = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

function conversationsFromDatabase(database: Database): CursorConversation[] {
  const parts = new Map<string, ConversationParts>();
  const getParts = (composerId: string): ConversationParts => {
    const existing = parts.get(composerId);
    if (existing) return existing;
    const created = { composerId };
    parts.set(composerId, created);
    return created;
  };
  const dataRows = database.all<Record<string, unknown>>(`SELECT
    json_extract(value, '$.composerId') AS composerId,
    json_extract(value, '$.createdAt') AS createdAt,
    json_extract(value, '$.lastUpdatedAt') AS lastUpdatedAt,
    json_extract(value, '$.conversationCheckpointLastUpdatedAt') AS checkpointAt,
    json_extract(value, '$.modelConfig.modelName') AS model,
    json_extract(value, '$.contextTokensUsed') AS contextTokensUsed
    FROM cursorDiskKV WHERE key LIKE 'composerData:%'`);
  for (const row of dataRows) {
    const composerId = textValue(row.composerId);
    if (!composerId) continue;
    const item = getParts(composerId);
    const createdAt = instantValue(row.createdAt);
    const lastUpdatedAt = instantValue(row.lastUpdatedAt);
    const checkpointAt = instantValue(row.checkpointAt);
    const model = textValue(row.model);
    const contextTokensUsed = numberValue(row.contextTokensUsed);
    if (createdAt !== undefined) item.createdAt = createdAt;
    if (lastUpdatedAt !== undefined) item.lastUpdatedAt = lastUpdatedAt;
    if (checkpointAt !== undefined) item.checkpointAt = checkpointAt;
    if (model !== undefined) item.model = model;
    if (contextTokensUsed !== undefined) item.contextTokensUsed = contextTokensUsed;
  }
  const headerRows = database.all<Record<string, unknown>>(
    'SELECT composerId, createdAt, lastUpdatedAt, checkpointAt FROM composerHeaders',
  );
  for (const row of headerRows) {
    const composerId = textValue(row.composerId);
    if (!composerId) continue;
    const item = getParts(composerId);
    const createdAt = instantValue(row.createdAt);
    if (item.createdAt === undefined && createdAt !== undefined) item.createdAt = createdAt;
    const lastUpdatedAt = Math.max(item.lastUpdatedAt ?? 0, instantValue(row.lastUpdatedAt) ?? 0);
    const checkpointAt = Math.max(item.checkpointAt ?? 0, instantValue(row.checkpointAt) ?? 0);
    if (lastUpdatedAt > 0) item.lastUpdatedAt = lastUpdatedAt;
    if (checkpointAt > 0) item.checkpointAt = checkpointAt;
  }
  const userRows = database.all<Record<string, unknown>>(`SELECT
    substr(substr(key, 10), 1, instr(substr(key, 10), ':') - 1) AS composerId,
    json_extract(value, '$.createdAt') AS createdAt,
    json_extract(value, '$.modelInfo.modelName') AS model
    FROM cursorDiskKV
    WHERE key LIKE 'bubbleId:%' AND CAST(json_extract(value, '$.type') AS INTEGER) = 1`);
  for (const row of userRows) {
    const composerId = textValue(row.composerId);
    if (!composerId) continue;
    const item = getParts(composerId);
    const lastMessageAt = Math.max(item.lastMessageAt ?? 0, instantValue(row.createdAt) ?? 0);
    if (lastMessageAt > 0) item.lastMessageAt = lastMessageAt;
    const model = textValue(row.model);
    if (item.model === undefined && model !== undefined) item.model = model;
  }
  const conversations: CursorConversation[] = [];
  for (const item of parts.values()) {
    if (item.createdAt === undefined) continue;
    const lastActivityAt = Math.max(item.createdAt, item.lastUpdatedAt ?? 0, item.checkpointAt ?? 0, item.lastMessageAt ?? 0);
    conversations.push({
      sessionId: `cursor:conversation:${hashValue(item.composerId)}`,
      createdAt: new Date(item.createdAt).toISOString(),
      lastActivityAt: new Date(lastActivityAt).toISOString(),
      model: item.model ?? null,
      contextTokensUsed: item.contextTokensUsed ?? null,
    });
  }
  return conversations.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.sessionId.localeCompare(right.sessionId));
}

export async function readCursorConversations(home: string, options: CursorStoreReadOptions = {}): Promise<CursorStoreReadResult> {
  if (!options.dataFolder) throw new Error('readCursorConversations needs the data folder for its copy');
  const source = path.join(home, 'User', 'globalStorage', 'state.vscdb');
  const sourceFiles = [source, `${source}-wal`, `${source}-shm`];
  const firstMain = await snapshot(source);
  if (!firstMain.exists) return { conversations: [], failedCopy: false };
  const run = await startVendorCopy(options.dataFolder);
  const target = path.join(run.folder, 'state.vscdb');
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
        await options.afterCopyAttempt?.(attempt);
        const after = await Promise.all(sourceFiles.map(snapshot));
        copied = sameSnapshot(before, after);
        if (copied) copiedWithWal = before[1]?.exists ?? false;
      } catch (error) {
        if (error instanceof DataFolderCopyError) throw error;
        copied = false;
      }
    }
    if (!copied) return { conversations: [], failedCopy: true };
    options.onDatabaseOpen?.(target);
    let database: Database | undefined;
    try {
      database = await openDatabase({ file: target, readonly: true });
      if (copiedWithWal && database.driver === 'sql.js') return { conversations: [], failedCopy: true };
      const check = database.get<Record<string, unknown>>('PRAGMA quick_check');
      if (String(Object.values(check ?? {})[0] ?? '') !== 'ok') return { conversations: [], failedCopy: true };
      return { conversations: conversationsFromDatabase(database), failedCopy: false };
    } catch {
      return { conversations: [], failedCopy: true };
    } finally {
      await database?.close();
    }
  } finally {
    await run.release();
  }
}
