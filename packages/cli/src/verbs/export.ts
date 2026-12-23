import { projectExportRecord, type ExportRecord } from '../../../engine/src/export/index.js';
import { buildHtmlReport, streamHtmlReport } from '../../../engine/src/html/index.js';
import { storeReceipt } from '../../../engine/src/receipts/index.js';
import { reportRecordQuery } from '../../../engine/src/report.js';
import { openStore, type Store } from '../../../engine/src/store/index.js';
import type { ReportOptions } from '../../../engine/src/report.js';

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export type ExportFormat = 'json' | 'csv' | 'ndjson';
export type ExportWriter = (chunk: string) => void | Promise<void>;

export async function streamStoreExport(store: Store, format: ExportFormat, all: boolean,
  filters: Partial<ReportOptions>, write: ExportWriter): Promise<void> {
  const records = function* (): IterableIterator<ExportRecord> {
    for (const record of store.iterateRecords(reportRecordQuery(filters))) yield projectExportRecord(record, all);
  };
  if (format === 'json') {
    const meta = { schemaVersion: store.schemaVersion, ...(all ? { machineId: store.machineId } : {}) };
    await write(`{"schema":"aiplanaudit.export.v1","meta":${JSON.stringify(meta)},"records":[`);
    let first = true;
    for (const record of records()) {
      if (!first) await write(',');
      await write(JSON.stringify(record));
      first = false;
    }
    await write(']}');
    return;
  }
  if (format === 'ndjson') {
    let first = true;
    for (const record of records()) {
      if (!first) await write('\n');
      await write(JSON.stringify(record));
      first = false;
    }
    return;
  }
  const iterator = records();
  const first = iterator.next();
  if (first.done) return;
  const columns = Object.keys(first.value);
  await write(columns.join(','));
  await write('\r\n');
  await write(columns.map((column) => csvCell(first.value[column as keyof ExportRecord])).join(','));
  for (const record of iterator) {
    await write('\r\n');
    await write(columns.map((column) => csvCell(record[column as keyof ExportRecord])).join(','));
  }
}

export async function streamExportResult(storeOverride: string | undefined, format: ExportFormat, all: boolean,
  filters: Partial<ReportOptions>, write: ExportWriter): Promise<void> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  try { await streamStoreExport(store, format, all, filters, write); }
  finally { await store.close(); }
}

export async function exportResult(storeOverride: string | undefined, format: ExportFormat, all: boolean,
  filters: Partial<ReportOptions> = {}): Promise<string> {
  const chunks: string[] = [];
  await streamExportResult(storeOverride, format, all, filters, (chunk) => { chunks.push(chunk); });
  return chunks.join('');
}

export async function htmlExportResult(storeOverride: string | undefined, filters: Partial<ReportOptions>,
  warning?: (message: string) => void, fullSessionIds?: boolean): Promise<string> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let result: ReturnType<typeof buildHtmlReport>;
  try { result = buildHtmlReport(store, filters, new Date(), fullSessionIds); }
  finally { await store.close(); }
  try { await storeReceipt(storeOverride, result.receipt); }
  catch (error) { warning?.(`receipt ${result.receipt.id} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
  return result.html;
}

export async function streamHtmlExportResult(storeOverride: string | undefined, filters: Partial<ReportOptions>,
  write: ExportWriter, warning?: (message: string) => void, fullSessionIds?: boolean): Promise<void> {
  const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
  let result: Awaited<ReturnType<typeof streamHtmlReport>>;
  try {
    if (store.database.driver === 'sql.js') warning?.('You can see the driver and why it was chosen with aiplanaudit doctor. The WASM SQLite fallback holds the whole store in memory. HTML export needs more memory than the store file size. If you want to try the prebuilt SQLite driver, unset AIPLANAUDIT_FORCE_WASM if it is set.');
    result = await streamHtmlReport(store, filters, write, new Date(), fullSessionIds);
  }
  finally { await store.close(); }
  try { await storeReceipt(storeOverride, result.receipt); }
  catch (error) { warning?.(`receipt ${result.receipt.id} could not be stored: ${error instanceof Error ? error.message : 'write failed'}`); }
}
