import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { LATEST_SCHEMA_VERSION, openStore, recordColumns, recordContent, type OpenStoreOptions, type StoreRecord } from '../store/index.js';

export const IMPORT_INPUT_SCHEMA = 'aiplanaudit.import.records.v1';

export class ImportFormatError extends Error {}

export interface ImportMachineCounts {
  machineId: string;
  rowsRead: number;
  added: number;
  updated: number;
  unchanged: number;
  keptAsNewer: number;
  heldUnderAnotherMachine: number;
}

export interface ImportResult {
  schema: 'aiplanaudit.import.v1';
  format: 'json' | 'ndjson' | 'csv';
  rowsRead: number;
  machines: ImportMachineCounts[];
  receiptId: string;
}

interface ParsedImport {
  format: ImportResult['format'];
  records: StoreRecord[];
  sourceMachineIds: string[];
}

const nullableColumns = new Set<keyof StoreRecord>(['accountId', 'sessionId', 'parentSessionId', 'projectKey', 'model', 'tierName']);
const integerColumns = new Set<keyof StoreRecord>([
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'reasoningTokens', 'sourceOffset',
]);
const tiers = new Set<StoreRecord['tier']>(['standard', 'fast', 'priority', 'batch', 'long-context']);

function csvRows(input: string): string[][] {
  if (input.length === 0) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') { cell += '"'; index += 1; }
      else if (character === '"') quoted = false;
      else cell += character;
      continue;
    }
    if (character === '"' && cell.length === 0) quoted = true;
    else if (character === ',') { row.push(cell); cell = ''; }
    else if (character === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (character !== '\r') cell += character;
  }
  if (quoted) throw new ImportFormatError('truncated CSV quoted field');
  if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

function integer(value: unknown, column: string): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new ImportFormatError(`${column} must be a non-negative safe integer`);
  return parsed;
}

function validateRecord(value: unknown, rowNumber: number, csv = false): StoreRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ImportFormatError(`row ${rowNumber} is not an object`);
  const input = value as Record<string, unknown>;
  const expected = new Set<string>(recordColumns);
  // An export of 0.1.0 has no tierName.
  for (const column of recordColumns) if (!(column in input) && column !== 'tierName') throw new ImportFormatError(`row ${rowNumber} is missing ${column}`);
  for (const column of Object.keys(input)) if (!expected.has(column)) throw new ImportFormatError(`row ${rowNumber} has unknown column ${column}`);
  const output: Record<string, unknown> = {};
  for (const column of recordColumns) {
    const valueAtColumn = column === 'tierName' ? input[column] ?? null : input[column];
    if (nullableColumns.has(column)) {
      if (valueAtColumn === null || (csv && valueAtColumn === '')) output[column] = null;
      else if (typeof valueAtColumn === 'string') output[column] = valueAtColumn;
      else throw new ImportFormatError(`row ${rowNumber} has a bad ${column}`);
    } else if (integerColumns.has(column)) {
      output[column] = integer(valueAtColumn, column);
    } else {
      if (typeof valueAtColumn !== 'string' || valueAtColumn.length === 0) throw new ImportFormatError(`row ${rowNumber} has a bad ${column}`);
      output[column] = valueAtColumn;
    }
  }
  if (!tiers.has(output.tier as StoreRecord['tier'])) throw new ImportFormatError(`row ${rowNumber} has a bad tier`);
  if (!['claude', 'codex', 'cursor'].includes(output.vendor as string)) throw new ImportFormatError(`row ${rowNumber} has a bad vendor`);
  if (!(output.id as string).startsWith(`${output.vendor}:`)) throw new ImportFormatError(`row ${rowNumber} has an id for another vendor`);
  const at = output.at as string;
  if (Number.isNaN(Date.parse(at))) throw new ImportFormatError(`row ${rowNumber} has an unparseable at`);
  output.at = new Date(at).toISOString();
  const day = output.localDay as string;
  const parsedDay = new Date(`${day}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== day) throw new ImportFormatError(`row ${rowNumber} has a bad localDay`);
  if (!new RegExp(`^${output.vendor}-\\d+$`).test(output.readerVersion as string)) throw new ImportFormatError(`row ${rowNumber} has a bad readerVersion`);
  return output as unknown as StoreRecord;
}

function parseJsonDocument(value: Record<string, unknown>): ParsedImport {
  if (value.schema !== 'aiplanaudit.export.v1') throw new ImportFormatError('unknown export schema');
  if (value.meta === null || typeof value.meta !== 'object' || Array.isArray(value.meta)) throw new ImportFormatError('export meta is missing');
  const meta = value.meta as Record<string, unknown>;
  if (!Number.isSafeInteger(meta.schemaVersion) || Number(meta.schemaVersion) < 1 || Number(meta.schemaVersion) > LATEST_SCHEMA_VERSION) throw new ImportFormatError('export schema version is newer than this store');
  if (typeof meta.machineId !== 'string' || meta.machineId.length === 0) throw new ImportFormatError('export was not made with --all');
  if (!Array.isArray(value.records)) throw new ImportFormatError('export records are missing');
  const records = value.records.map((record, index) => validateRecord(record, index + 1));
  return { format: 'json', records, sourceMachineIds: [...new Set(records.map((record) => record.machineId))].sort() };
}

export function parseImport(input: string): ParsedImport {
  if (input.trim().length === 0) return { format: 'csv', records: [], sourceMachineIds: [] };
  if (input.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(input) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const object = parsed as Record<string, unknown>;
        if ('schema' in object || 'meta' in object || 'records' in object) return parseJsonDocument(object);
        return { format: 'ndjson', records: [validateRecord(object, 1)], sourceMachineIds: [String(object.machineId)] };
      }
    } catch (error) {
      if (error instanceof ImportFormatError) throw error;
    }
    const lines = input.split(/\r?\n/).filter((line) => line.length > 0);
    try {
      const records = lines.map((line, index) => validateRecord(JSON.parse(line), index + 1));
      return { format: 'ndjson', records, sourceMachineIds: [...new Set(records.map((record) => record.machineId))].sort() };
    } catch (error) {
      throw error instanceof ImportFormatError ? error : new ImportFormatError('file is not valid NDJSON');
    }
  }
  const rows = csvRows(input);
  if (rows.length === 0) return { format: 'csv', records: [], sourceMachineIds: [] };
  const header = rows.shift();
  const columns = header?.includes('tierName') ? recordColumns : recordColumns.filter((column) => column !== 'tierName');
  if (!header || header.length !== columns.length || header.some((column, index) => column !== columns[index])) {
    throw new ImportFormatError('file is not an aiplanaudit CSV export');
  }
  const records = rows.map((row, index) => {
    if (row.length !== columns.length) throw new ImportFormatError(`CSV row ${index + 1} has the wrong number of columns`);
    return validateRecord(Object.fromEntries(columns.map((column, columnIndex) => [column, row[columnIndex]])), index + 1, true);
  });
  return { format: 'csv', records, sourceMachineIds: [...new Set(records.map((record) => record.machineId))].sort() };
}

function importReceipt(records: StoreRecord[], sourceMachineIds: string[]) {
  const sorted = [...records].sort((left, right) => left.id.localeCompare(right.id)).map((record) => JSON.parse(recordContent(record)) as StoreRecord);
  const digest = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
  const inputsHash = createHash('sha256').update(`${IMPORT_INPUT_SCHEMA}\n${digest}`).digest('hex');
  const vendors: Record<string, number> = {};
  const machines: Record<string, number> = Object.fromEntries(sourceMachineIds.map((machine) => [machine, 0]));
  const readerVersions = new Set<string>();
  for (const record of records) {
    vendors[record.vendor] = (vendors[record.vendor] ?? 0) + 1;
    machines[record.machineId] = (machines[record.machineId] ?? 0) + 1;
    readerVersions.add(record.readerVersion);
  }
  const orderedAt = records.map((record) => record.at).sort();
  const id = `r-${inputsHash.slice(0, 24)}`;
  return {
    id,
    inputsHash,
    body: {
      schema: 'aiplanaudit.receipt.v1', kind: 'import', id,
      input: {
        schema: IMPORT_INPUT_SCHEMA, sourceMachineIds: [...sourceMachineIds].sort(), records: records.length,
        recordsByVendor: vendors, recordsByMachine: machines, readerVersions: [...readerVersions].sort(),
        atRange: { first: orderedAt[0] ?? null, last: orderedAt.at(-1) ?? null },
      },
    },
  } as const;
}

export async function importFile(file: string, storeOverride?: string,
  databaseOptions: Pick<OpenStoreOptions, 'forceWasm' | 'onPersist'> = {}): Promise<ImportResult> {
  const parsed = parseImport(await readFile(file, 'utf8'));
  const receipt = importReceipt(parsed.records, parsed.sourceMachineIds);
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), ...databaseOptions });
  const counts = new Map<string, ImportMachineCounts>(parsed.sourceMachineIds.map((machineId) => [machineId, {
    machineId, rowsRead: 0, added: 0, updated: 0, unchanged: 0, keptAsNewer: 0, heldUnderAnotherMachine: 0,
  }]));
  try {
    store.database.exec('BEGIN');
    try {
      for (const record of parsed.records) {
        const item = counts.get(record.machineId) as ImportMachineCounts;
        item.rowsRead += 1;
        const stored = store.database.get<StoreRecord>('SELECT * FROM records WHERE id = ?', [record.id]);
        const result = store.upsertRecord(record);
        if (stored && stored.machineId !== record.machineId) item.heldUnderAnotherMachine += 1;
        else if (result === 'added') item.added += 1;
        else if (result === 'updated') item.updated += 1;
        else if (result === 'unchanged') item.unchanged += 1;
        else item.keptAsNewer += 1;
      }
      store.putReceipt({ id: receipt.id, inputsHash: receipt.inputsHash, body: JSON.stringify(receipt.body), createdAt: new Date().toISOString() });
      store.database.exec('COMMIT');
    } catch (error) {
      store.database.exec('ROLLBACK');
      throw error;
    }
    return { schema: 'aiplanaudit.import.v1', format: parsed.format, rowsRead: parsed.records.length, machines: [...counts.values()], receiptId: receipt.id };
  } finally { await store.close(); }
}
