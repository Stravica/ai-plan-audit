import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ImportFormatError } from '../../import/index.js';
import { hashValue, openStore, type CursorBilledUsage, type OpenStoreOptions } from '../../store/index.js';

export const CURSOR_IMPORT_SCHEMA = 'aiplanaudit.cursorImport.v1';
export const CURSOR_IMPORT_INPUT_SCHEMA = 'cursor.usage.csv.v1';

export const CURSOR_USAGE_CORE_HEADERS = [
  'Date', 'Kind', 'Model', 'Max Mode', 'Input (w/ Cache Write)', 'Input (w/o Cache Write)',
  'Cache Read', 'Output Tokens', 'Total Tokens', 'Cost',
] as const;

export const CURSOR_USAGE_OPTIONAL_HEADERS = [
  'User', 'PR Author', 'Repo', 'PR Number', 'Cloud Agent ID', 'Automation ID',
] as const;

const sensitiveOptionalHeaders = CURSOR_USAGE_OPTIONAL_HEADERS.filter((header) => header !== 'User');
const knownHeaders = new Set<string>([...CURSOR_USAGE_CORE_HEADERS, ...CURSOR_USAGE_OPTIONAL_HEADERS]);

export interface CursorImportResult {
  schema: typeof CURSOR_IMPORT_SCHEMA;
  rowsRead: number;
  added: number;
  unchanged: number;
  tokenMismatches: number;
  freeRows: number;
  unknownExtraHeaders: number;
  nonBlankOptionalCells: number;
  first: string | null;
  last: string | null;
  receiptId: string;
}

interface ParsedCursorUsage {
  events: CursorBilledUsage[];
  rowsRead: number;
  tokenMismatches: number;
  freeRows: number;
  unknownExtraHeaders: number;
  nonBlankOptionalCells: number;
  first: string | null;
  last: string | null;
}

const cursorImportError = (message: string): ImportFormatError => new ImportFormatError(`cursor import: ${message}`);

function csvRows(input: string): string[][] {
  if (input.length === 0) throw cursorImportError('the file is not CSV');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let closedQuote = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index] as string;
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') { cell += '"'; index += 1; }
      else if (character === '"') { quoted = false; closedQuote = true; }
      else cell += character;
      continue;
    }
    if (closedQuote && character !== ',' && character !== '\n' && character !== '\r') {
      throw cursorImportError('the file is not CSV');
    }
    if (character === '"' && cell.length === 0) quoted = true;
    else if (character === ',') { row.push(cell); cell = ''; closedQuote = false; }
    else if (character === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; closedQuote = false; }
    else if (character !== '\r') {
      if (closedQuote) throw cursorImportError('the file is not CSV');
      cell += character;
    }
  }
  if (quoted) throw cursorImportError('the file is not CSV');
  if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

function token(value: string, column: string, rowNumber: number): number {
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) throw cursorImportError(`row ${rowNumber} has an invalid ${column}`);
  return parsed;
}

function cents(value: string, rowNumber: number): { billedAmount: string; free: boolean } {
  if (value === 'Free') return { billedAmount: '0.00', free: true };
  if (!/^\d+\.\d{2}$/.test(value)) throw cursorImportError(`row ${rowNumber} has an invalid Cost`);
  const amount = Number(value.slice(0, -3)) * 100 + Number(value.slice(-2));
  if (!Number.isSafeInteger(amount)) throw cursorImportError(`row ${rowNumber} has an invalid Cost`);
  return { billedAmount: value, free: false };
}

function eventDigest(headers: string[], values: string[]): string {
  const pairs = headers.map((header, index) => [header, values[index] ?? ''] as const)
    .filter(([header]) => header !== 'User')
    .sort(([left], [right]) => left.localeCompare(right));
  return hashValue(JSON.stringify(pairs));
}

export function parseCursorUsage(input: string): ParsedCursorUsage {
  const rows = csvRows(input);
  const header = rows.shift()?.map((value) => value.trim());
  if (!header || header.length === 0 || new Set(header).size !== header.length) throw cursorImportError('the file is not CSV');
  for (const required of CURSOR_USAGE_CORE_HEADERS) {
    if (!header.includes(required)) throw cursorImportError(`missing required column ${required}`);
  }
  const positions = new Map(header.map((name, index) => [name, index]));
  const value = (row: string[], name: string): string => row[positions.get(name) ?? -1] ?? '';
  const users = new Set<string>();
  const events: CursorBilledUsage[] = [];
  let tokenMismatches = 0;
  let freeRows = 0;
  let nonBlankOptionalCells = 0;
  for (const [index, row] of rows.entries()) {
    const rowNumber = index + 2;
    if (row.length === 1 && row[0] === '') continue;
    if (row.length !== header.length) throw cursorImportError(`row ${rowNumber} has the wrong number of columns`);
    const user = value(row, 'User');
    if (user) users.add(user);
    for (const optional of sensitiveOptionalHeaders) if (value(row, optional).trim().length > 0) nonBlankOptionalCells += 1;
    const at = value(row, 'Date');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) || Number.isNaN(Date.parse(at))) {
      throw cursorImportError(`row ${rowNumber} has an invalid Date`);
    }
    const tokenValues = [
      value(row, 'Input (w/ Cache Write)'), value(row, 'Input (w/o Cache Write)'), value(row, 'Cache Read'),
      value(row, 'Output Tokens'), value(row, 'Total Tokens'),
    ];
    const allBlank = tokenValues.every((item) => item === '');
    if (!allBlank && tokenValues.some((item) => item === '')) throw cursorImportError(`row ${rowNumber} has incomplete token columns`);
    const parsedTokens = allBlank ? null : tokenValues.map((item, tokenIndex) => token(item,
      ['Input (w/ Cache Write)', 'Input (w/o Cache Write)', 'Cache Read', 'Output Tokens', 'Total Tokens'][tokenIndex] as string,
      rowNumber));
    if (parsedTokens && parsedTokens[4] !== parsedTokens.slice(0, 4).reduce((sum, item) => sum + item, 0)) tokenMismatches += 1;
    const cost = cents(value(row, 'Cost'), rowNumber);
    if (cost.free) freeRows += 1;
    const maxModeValue = value(row, 'Max Mode');
    const maxMode = maxModeValue === 'Yes' ? true : maxModeValue === 'No' ? false : maxModeValue;
    events.push({
      eventDigest: eventDigest(header, row), at, kind: value(row, 'Kind'), model: value(row, 'Model'), maxMode,
      cacheWriteTokens: parsedTokens?.[0] ?? null, inputTokens: parsedTokens?.[1] ?? null,
      cacheReadTokens: parsedTokens?.[2] ?? null, outputTokens: parsedTokens?.[3] ?? null,
      totalTokens: parsedTokens?.[4] ?? null, billedAmount: cost.billedAmount, free: cost.free,
    });
  }
  if (users.size > 1) {
    throw cursorImportError('this file holds usage for more than one user; export a file for one user and import that');
  }
  const instants = events.map((event) => event.at).sort();
  return {
    events, rowsRead: events.length, tokenMismatches, freeRows,
    unknownExtraHeaders: header.filter((name) => !knownHeaders.has(name)).length,
    nonBlankOptionalCells, first: instants[0] ?? null, last: instants.at(-1) ?? null,
  };
}

function cursorImportReceipt(parsed: ParsedCursorUsage) {
  const digests = parsed.events.map((event) => event.eventDigest).sort();
  const inputsHash = createHash('sha256').update(`${CURSOR_IMPORT_INPUT_SCHEMA}\n${digests.join('\n')}`).digest('hex');
  const id = `r-${inputsHash.slice(0, 24)}`;
  return {
    id,
    inputsHash,
    body: {
      schema: 'aiplanaudit.receipt.v1' as const,
      kind: 'cursorImport' as const,
      id,
      input: {
        schema: CURSOR_IMPORT_INPUT_SCHEMA,
        events: parsed.rowsRead,
        atRange: { first: parsed.first, last: parsed.last },
      },
      cursorSources: parsed.first && parsed.last
        ? { billedUsage: { first: parsed.first, last: parsed.last }, localLog: 'outside the span when neither --account nor --machine is used' as const }
        : null,
    },
  };
}

export async function importCursorUsageFile(file: string, storeOverride?: string,
  databaseOptions: Pick<OpenStoreOptions, 'forceWasm' | 'onPersist'> = {}): Promise<CursorImportResult> {
  const parsed = parseCursorUsage(await readFile(file, 'utf8'));
  const receipt = cursorImportReceipt(parsed);
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), ...databaseOptions });
  let added = 0;
  try {
    await store.transaction(async () => {
      for (const event of parsed.events) {
        const maxModeBoolean = typeof event.maxMode === 'boolean' ? event.maxMode ? 1 : 0 : null;
        const maxModeRaw = typeof event.maxMode === 'string' ? event.maxMode : null;
        added += store.database.run(`INSERT OR IGNORE INTO cursorBilledUsage
          (eventDigest, at, kind, model, maxModeBoolean, maxModeRaw, cacheWriteTokens, inputTokens, cacheReadTokens,
            outputTokens, totalTokens, billedAmount, free)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [event.eventDigest, event.at, event.kind, event.model,
          maxModeBoolean, maxModeRaw, event.cacheWriteTokens, event.inputTokens, event.cacheReadTokens, event.outputTokens,
          event.totalTokens, event.billedAmount, event.free ? 1 : 0]).changes;
      }
      store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorImportSummary', ?)", [JSON.stringify({
        unknownExtraHeaders: parsed.unknownExtraHeaders,
        nonBlankOptionalCells: parsed.nonBlankOptionalCells,
        tokenMismatches: parsed.tokenMismatches,
      })]);
      store.putReceipt({ id: receipt.id, inputsHash: receipt.inputsHash, body: JSON.stringify(receipt.body), createdAt: new Date().toISOString() });
    });
  } finally { await store.close(); }
  return {
    schema: CURSOR_IMPORT_SCHEMA,
    rowsRead: parsed.rowsRead,
    added,
    unchanged: parsed.rowsRead - added,
    tokenMismatches: parsed.tokenMismatches,
    freeRows: parsed.freeRows,
    unknownExtraHeaders: parsed.unknownExtraHeaders,
    nonBlankOptionalCells: parsed.nonBlankOptionalCells,
    first: parsed.first,
    last: parsed.last,
    receiptId: receipt.id,
  };
}
