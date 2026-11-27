import type { Store } from '../../store/index.js';
import { safeCursorClientVersion } from './raw.js';

export interface CursorDiagnosticSummary {
  versions: string[];
  ambiguousTimes: number;
}

const emptySummary = (): CursorDiagnosticSummary => ({ versions: [], ambiguousTimes: 0 });

export function readCursorDiagnosticSummary(store: Store): CursorDiagnosticSummary {
  const database = (store as Store & { database?: Store['database'] }).database;
  if (!database) return emptySummary();
  const value = database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'cursorDiagnosticSummary'")?.value;
  if (!value) return emptySummary();
  try {
    const parsed = JSON.parse(value) as Partial<CursorDiagnosticSummary>;
    return {
      versions: Array.isArray(parsed.versions)
        ? [...new Set(parsed.versions
          .filter((version): version is string => typeof version === 'string')
          .map(safeCursorClientVersion))].sort()
        : [],
      ambiguousTimes: typeof parsed.ambiguousTimes === 'number' && parsed.ambiguousTimes > 0
        ? parsed.ambiguousTimes : 0,
    };
  } catch {
    return emptySummary();
  }
}
