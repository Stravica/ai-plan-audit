import type { Store, StoreRecord } from '../../store/index.js';
import { recordsFromEvent } from './schema.js';

// An earlier build read a response's service_tier before its speed, so a fast response was stored as standard. Each such
// row is put right, once, from its own stored raw event; the mark says a scan of this vendor has looked.
const MEND_KEY = 'claudeFastRowsMended';

type SlowRow = Pick<StoreRecord, 'id' | 'at' | 'sourceFile' | 'sourceOffset'>;

// Returns the ids of the rows changed.
export function mendFastRows(store: Store): string[] {
  if (store.database.get('SELECT value FROM meta WHERE key = ?', [MEND_KEY])) return [];
  const rows = store.database.all<SlowRow>(`SELECT r.id, r.at, r.sourceFile, r.sourceOffset FROM records r
    JOIN rawEvents e ON e.vendor = 'claude' AND e.sourceFile = r.sourceFile AND e.sourceOffset = r.sourceOffset
    WHERE r.vendor = 'claude' AND r.machineId = ? AND r.tier <> 'fast' AND e.envelope LIKE '%"speed":"fast"%' ORDER BY r.id`, [store.machineId]);
  const done: string[] = [];
  for (const row of rows) {
    const event = store.database.get<{ envelope: string }>("SELECT envelope FROM rawEvents WHERE vendor = 'claude' AND sourceFile = ? AND sourceOffset = ?",
      [row.sourceFile, row.sourceOffset]);
    let envelope: unknown;
    try { envelope = JSON.parse(event?.envelope ?? ''); } catch { continue; }
    const right = recordsFromEvent(envelope, { machineId: store.machineId, sourceFile: row.sourceFile, sourceOffset: row.sourceOffset })
      .find((record) => record.id === row.id);
    if (right?.tier !== 'fast' || right.at !== row.at) continue;
    store.database.run("UPDATE records SET tier = 'fast' WHERE id = ?", [row.id]);
    done.push(row.id);
  }
  store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, 'done')", [MEND_KEY]);
  return done;
}
