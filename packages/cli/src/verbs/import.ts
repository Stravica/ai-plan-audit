import { importFile, type ImportResult } from '../../../engine/src/import/index.js';
import { importCursorUsageFile, type CursorImportResult } from '../../../engine/src/readers/cursor/import.js';

export async function importResult(file: string, storeOverride?: string): Promise<ImportResult> {
  return importFile(file, storeOverride);
}

export function formatImport(result: ImportResult): string {
  const machines = result.machines.length === 0 ? 'no source machines' : result.machines.map((item) =>
    `${item.machineId}: ${item.rowsRead} read, ${item.added} added, ${item.updated} updated, ${item.unchanged} unchanged, ${item.keptAsNewer} kept as newer, ${item.heldUnderAnotherMachine} held under another machine`).join('; ');
  return `import: ${result.rowsRead} rows read; ${machines}`;
}

export async function cursorImportResult(file: string, storeOverride?: string): Promise<CursorImportResult> {
  return importCursorUsageFile(file, storeOverride);
}

export function formatCursorImport(result: CursorImportResult): string {
  return `cursor import: ${result.rowsRead} ${result.rowsRead === 1 ? 'row' : 'rows'} read, ${result.added} added, ${result.unchanged} unchanged. Usage file dates: ${result.first ?? 'none'} to ${result.last ?? 'none'}`;
}
