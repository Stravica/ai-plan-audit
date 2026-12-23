import type { StoreRecord } from '../store/index.js';

export interface ExportDocument { schema: 'aiplanaudit.export.v1'; meta: { schemaVersion: number; machineId?: string }; records: StoreRecord[] }

export type ExportRecord = StoreRecord | Omit<StoreRecord, 'machineId' | 'accountId'>;

export function projectExportRecord(record: StoreRecord, all: boolean): ExportRecord {
  // Every exported record has the field, empty where the log's tier word is no other than tier.
  const projected: Partial<StoreRecord> = { ...record, tierName: record.tierName ?? null };
  if (all) return projected as StoreRecord;
  delete projected.machineId;
  delete projected.accountId;
  return projected as Omit<StoreRecord, 'machineId' | 'accountId'>;
}

export function exportDocument(records: StoreRecord[], schemaVersion: number, all: boolean, machineId: string): ExportDocument {
  const projected = records.map((record) => projectExportRecord(record, all)) as StoreRecord[];
  return { schema: 'aiplanaudit.export.v1', meta: { schemaVersion, ...(all ? { machineId } : {}) }, records: projected };
}
