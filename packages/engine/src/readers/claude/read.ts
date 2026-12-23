import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Store } from '../../store/index.js';
import { compareReaderVersions, hashValue } from '../../store/index.js';
import { FileReadError, forEachLine, READ_CHUNK_BYTES } from '../lines.js';
import { claudeLocationTable, currentPlatformInput } from './detect.js';
import { mendFastRows } from './repair.js';
import { CLAUDE_READER_VERSION, eventKind, isUnknownKind, projectEnvelope, recordsFromEvent, sniffVersion } from './schema.js';

export interface ScanSummary {
  vendor: 'claude';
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
}

// Folders of working files that Claude Code keeps directly in a session's own folder: no transcript stands in them.
const WORKING_FOLDERS = new Set(['scratchpad', 'tool-results']);
const SESSION_FOLDER_DEPTH = 2;

async function jsonlFiles(folder: string, depth = 0): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) return depth === SESSION_FOLDER_DEPTH && WORKING_FOLDERS.has(entry.name) ? [] : jsonlFiles(target, depth + 1);
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [target] : [];
  }));
  return nested.flat();
}

export async function scanClaude(store: Store, env: NodeJS.ProcessEnv = process.env, existingRecordIds?: ReadonlySet<string>): Promise<ScanSummary> {
  const summary: ScanSummary = {
    vendor: 'claude', filesSeen: 0, filesSkipped: 0, recordsAdded: 0, recordsUpdated: 0, unknownEvents: 0,
    unknownByKind: {}, unparsedLines: 0, cursorsAdvanced: 0, filesReRead: 0, versions: [],
  };
  const versions = new Set<string>();
  const preexisting = existingRecordIds ?? new Set(store.records().map((record) => record.id));
  const updatedIds = new Set<string>(mendFastRows(store));
  summary.recordsUpdated = updatedIds.size;
  const roots = [...new Set(claudeLocationTable(currentPlatformInput(env))
    .filter((row) => row.readByThisVersion)
    .map((row) => row.path))];
  const files: string[] = [];
  for (const root of roots) {
    try {
      files.push(...await jsonlFiles(root));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      throw new Error(`Claude source cannot be read: ${root} (${code ?? 'unknown'})`);
    }
  }
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  for (const file of [...new Set(files)].sort()) {
    summary.filesSeen += 1;
    const sourceFile = hashValue(file);
    let details: Awaited<ReturnType<typeof stat>>;
    let handle: FileHandle;
    try {
      details = await stat(file);
      handle = await open(file, 'r');
    } catch {
      summary.filesSkipped += 1;
      continue;
    }
    let cursor: ReturnType<Store['getCursor']> = undefined;
    let reset = false;
    let start = 0;
    let consumed = 0;
    const processLine = (lineBytes: Buffer, offset: number, finalWithoutLf: boolean): boolean => {
        const withoutCr = lineBytes.at(-1) === 13 ? lineBytes.subarray(0, -1) : lineBytes;
        if (withoutCr.length === 0) return true;
        let event: unknown;
        try {
          event = JSON.parse(withoutCr.toString('utf8'));
        } catch {
          if (finalWithoutLf) return false;
          summary.unparsedLines += 1;
          store.insertRawEvent({
            vendor: 'claude', sourceFile, sourceOffset: offset, sniffedVersion: 'unknown',
            readerVersion: CLAUDE_READER_VERSION, eventKind: 'unknown', becameRecord: false,
            envelope: JSON.stringify(projectEnvelope(undefined, true)),
          });
          return true;
        }
        const kind = eventKind(event);
        const version = sniffVersion(event);
        versions.add(version);
        if (isUnknownKind(kind)) {
          summary.unknownEvents += 1;
          summary.unknownByKind[kind] = (summary.unknownByKind[kind] ?? 0) + 1;
        }
        const subagent = file.split(path.sep).includes('subagents');
        const eventObject = event && typeof event === 'object' ? event as Record<string, unknown> : {};
        const records = recordsFromEvent(event, { machineId: store.machineId, sourceFile, sourceOffset: offset,
          ...(subagent && typeof eventObject.sessionId === 'string' ? { subagentParentSessionId: eventObject.sessionId } : {}),
          ...(subagent && typeof eventObject.agentId === 'string' ? { subagentId: eventObject.agentId } : {}) });
        let becameRecord = false;
        for (const record of records) {
          const result = store.upsertRecord(record);
          if (result === 'added') summary.recordsAdded += 1;
          if (result === 'updated' && preexisting.has(record.id) && !updatedIds.has(record.id)) {
            summary.recordsUpdated += 1;
            updatedIds.add(record.id);
          }
          becameRecord ||= records.length > 0;
        }
        store.insertRawEvent({
          vendor: 'claude', sourceFile, sourceOffset: offset, sniffedVersion: version,
          readerVersion: CLAUDE_READER_VERSION, eventKind: kind, becameRecord,
          envelope: JSON.stringify(projectEnvelope(event)),
        });
        return true;
    };
    let read: Awaited<ReturnType<typeof forEachLine>> | undefined;
    try {
      cursor = store.getCursor(sourceFile);
      reset = Boolean(cursor && (details.size < cursor.size || details.mtimeMs < cursor.mtime
        || compareReaderVersions(CLAUDE_READER_VERSION, cursor.readerVersion) > 0));
      start = reset ? 0 : cursor?.byteOffset ?? 0;
      read = await forEachLine(handle, start, buffer, (line, offset) => {
        processLine(line, offset, false);
        consumed = offset + line.length + 1 - start;
      });
    } catch (error) {
      // A read that fails part-way skips the file and keeps its cursor, as a failed whole read did; the rows of the
      // lines already read stay, and the next scan reads them again from the cursor, replacing them by key.
      if (!(error instanceof FileReadError)) throw error;
    } finally {
      await handle.close();
    }
    if (!read) {
      summary.filesSkipped += 1;
      continue;
    }
    if (reset) summary.filesReRead += 1;
    const { tail, tailOffset, end } = read;
    if (tail.length > 0 && processLine(tail, tailOffset, true)) consumed = end - start;
    const byteOffset = start + consumed;
    store.putCursor({ sourceFile, size: details.size, mtime: details.mtimeMs, byteOffset, readerVersion: CLAUDE_READER_VERSION });
    if (byteOffset > (cursor?.byteOffset ?? 0)) summary.cursorsAdvanced += 1;
  }
  summary.versions = [...versions].sort();
  return summary;
}
