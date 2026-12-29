import type { Database } from './database.js';

export const LATEST_SCHEMA_VERSION = 7;

// A store that a newer version made or upgraded.
export class NewerStoreError extends Error {
  constructor(store: number) {
    super(`Cannot open store made or upgraded by a newer AI Plan Audit version (format ${store}, this version's maximum ${LATEST_SCHEMA_VERSION}); update with npm install -g aiplanaudit.`);
    this.name = 'NewerStoreError';
  }
}

export class StoreUpgradeDiskFullError extends Error {
  constructor() {
    super('Disk full: the store could not be upgraded and is unchanged; free some disk space and run the command again.');
    this.name = 'StoreUpgradeDiskFullError';
  }
}

// The database's own full error, by either driver, or the system's.
function diskFull(error: unknown): boolean {
  const { code, message } = error instanceof Error ? error as NodeJS.ErrnoException : { code: undefined, message: '' };
  return code === 'SQLITE_FULL' || code === 'ENOSPC' || message.includes('database or disk is full');
}

interface Migration {
  version: number;
  sql: string;
  // Work that depends on what the table already holds, run after the statements and in the same transaction.
  then?: (database: Database) => void;
}

const migrations: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS records (
        id TEXT PRIMARY KEY,
        vendor TEXT NOT NULL,
        machineId TEXT NOT NULL,
        accountId TEXT,
        sessionId TEXT NOT NULL,
        parentSessionId TEXT,
        projectKey TEXT,
        model TEXT,
        tier TEXT NOT NULL CHECK (tier IN ('standard', 'fast', 'priority', 'batch', 'long-context')),
        inputTokens INTEGER NOT NULL,
        outputTokens INTEGER NOT NULL,
        cacheReadTokens INTEGER NOT NULL,
        cacheWrite5mTokens INTEGER NOT NULL,
        cacheWrite1hTokens INTEGER NOT NULL,
        reasoningTokens INTEGER NOT NULL,
        at TEXT NOT NULL,
        localDay TEXT NOT NULL,
        readerVersion TEXT NOT NULL,
        sourceFile TEXT NOT NULL,
        sourceOffset INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rawEvents (
        vendor TEXT NOT NULL,
        sourceFile TEXT NOT NULL,
        sourceOffset INTEGER NOT NULL,
        sniffedVersion TEXT NOT NULL,
        readerVersion TEXT NOT NULL,
        eventKind TEXT NOT NULL,
        becameRecord INTEGER NOT NULL,
        envelope TEXT NOT NULL,
        PRIMARY KEY (vendor, sourceFile, sourceOffset)
      );
      CREATE TABLE IF NOT EXISTS cursors (
        sourceFile TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime REAL NOT NULL,
        byteOffset INTEGER NOT NULL,
        readerVersion TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS records_at ON records(at);
      CREATE INDEX IF NOT EXISTS records_session ON records(sessionId);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY,
        inputsHash TEXT NOT NULL,
        body TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS quotaObservations (
        quotaObservationId TEXT PRIMARY KEY,
        vendor TEXT NOT NULL,
        machineId TEXT NOT NULL,
        accountId TEXT,
        windowLabel TEXT NOT NULL,
        windowMinutes INTEGER,
        usedPercent REAL NOT NULL,
        resetsAt TEXT,
        observedAt TEXT NOT NULL,
        scope TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('statusline', 'rollout', 'endpoint'))
      );
      CREATE INDEX IF NOT EXISTS quota_observations_series
        ON quotaObservations(vendor, machineId, accountId, windowMinutes, scope, observedAt);
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS corrections (
        id TEXT PRIMARY KEY,
        sourceHash TEXT NOT NULL,
        vendor TEXT NOT NULL CHECK (vendor IN ('claude', 'codex')),
        localDay TEXT NOT NULL,
        model TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('subagents', 'rewrittenTranscripts', 'priceTable', 'forksAndResumes', 'unknown')),
        tokenDelta INTEGER NOT NULL,
        costMicroUnitsDelta INTEGER NOT NULL,
        reason TEXT NOT NULL,
        author TEXT NOT NULL CHECK (author = 'user'),
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS corrections_source ON corrections(sourceHash, vendor, localDay, model);
    `,
  },
  {
    version: 5,
    sql: `
      CREATE TABLE recordsWithNullableSession (
        id TEXT PRIMARY KEY,
        vendor TEXT NOT NULL,
        machineId TEXT NOT NULL,
        accountId TEXT,
        sessionId TEXT,
        parentSessionId TEXT,
        projectKey TEXT,
        model TEXT,
        tier TEXT NOT NULL CHECK (tier IN ('standard', 'fast', 'priority', 'batch', 'long-context')),
        inputTokens INTEGER NOT NULL,
        outputTokens INTEGER NOT NULL,
        cacheReadTokens INTEGER NOT NULL,
        cacheWrite5mTokens INTEGER NOT NULL,
        cacheWrite1hTokens INTEGER NOT NULL,
        reasoningTokens INTEGER NOT NULL,
        at TEXT NOT NULL,
        localDay TEXT NOT NULL,
        readerVersion TEXT NOT NULL,
        sourceFile TEXT NOT NULL,
        sourceOffset INTEGER NOT NULL
      );
      INSERT INTO recordsWithNullableSession
        (id, vendor, machineId, accountId, sessionId, parentSessionId, projectKey, model, tier, inputTokens, outputTokens,
          cacheReadTokens, cacheWrite5mTokens, cacheWrite1hTokens, reasoningTokens, at, localDay, readerVersion, sourceFile, sourceOffset)
        SELECT id, vendor, machineId, accountId, sessionId, parentSessionId, projectKey, model, tier, inputTokens, outputTokens,
          cacheReadTokens, cacheWrite5mTokens, cacheWrite1hTokens, reasoningTokens, at, localDay, readerVersion, sourceFile, sourceOffset
        FROM records;
      DROP TABLE records;
      ALTER TABLE recordsWithNullableSession RENAME TO records;
      CREATE INDEX records_at ON records(at);
      CREATE INDEX records_session ON records(sessionId);
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS cursorBilledUsage (
        eventDigest TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        model TEXT NOT NULL,
        maxModeBoolean INTEGER,
        maxModeRaw TEXT,
        cacheWriteTokens INTEGER,
        inputTokens INTEGER,
        cacheReadTokens INTEGER,
        outputTokens INTEGER,
        totalTokens INTEGER,
        billedAmount TEXT NOT NULL,
        free INTEGER NOT NULL CHECK (free IN (0, 1))
      );
      CREATE INDEX IF NOT EXISTS cursor_billed_usage_at ON cursorBilledUsage(at);
    `,
  },
  {
    // A check cannot be widened in place, so the readings table is rebuilt; records only gains a column.
    version: 7,
    sql: `
      CREATE TABLE quotaObservationsWithSeverity (
        quotaObservationId TEXT PRIMARY KEY,
        vendor TEXT NOT NULL,
        machineId TEXT NOT NULL,
        accountId TEXT,
        windowLabel TEXT NOT NULL,
        windowMinutes INTEGER,
        usedPercent REAL NOT NULL,
        resetsAt TEXT,
        observedAt TEXT NOT NULL,
        scope TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('statusline', 'rollout', 'endpoint', 'claudeUsage')),
        severity TEXT
      );
      INSERT INTO quotaObservationsWithSeverity
        (quotaObservationId, vendor, machineId, accountId, windowLabel, windowMinutes, usedPercent, resetsAt, observedAt, scope, source)
        SELECT quotaObservationId, vendor, machineId, accountId, windowLabel, windowMinutes, usedPercent, resetsAt, observedAt, scope, source
        FROM quotaObservations;
      DROP TABLE quotaObservations;
      ALTER TABLE quotaObservationsWithSeverity RENAME TO quotaObservations;
      CREATE INDEX quota_observations_series
        ON quotaObservations(vendor, machineId, accountId, windowMinutes, scope, observedAt);
    `,
    then(database) {
      const columns = database.all<{ name: string }>('PRAGMA table_info(records)').map((column) => column.name);
      if (!columns.includes('tierName')) database.exec('ALTER TABLE records ADD COLUMN tierName TEXT');
    },
  },
];

export function migrate(database: Database): number {
  let from = 0;
  try {
    const current = Number(database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schemaVersion'")?.value ?? 0);
    if (current === LATEST_SCHEMA_VERSION) return current;
    if (current > LATEST_SCHEMA_VERSION) throw new NewerStoreError(current);
  } catch (error) {
    if (error instanceof NewerStoreError) throw error;
  }
  database.exec('BEGIN');
  try {
    database.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const current = Number(database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schemaVersion'")?.value ?? 0);
    if (current > LATEST_SCHEMA_VERSION) throw new NewerStoreError(current);
    from = current;
    for (const migration of migrations) {
      if (migration.version <= current) continue;
      database.exec(migration.sql);
      migration.then?.(database);
      database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('schemaVersion', ?)", [String(migration.version)]);
    }
    database.exec('COMMIT');
  } catch (error) {
    // A full disk can have ended the transaction already, and the fallback driver has ended it before it writes the file.
    try { database.exec('ROLLBACK'); } catch { /* there is no transaction left to undo */ }
    database.discard();
    throw from > 0 && diskFull(error) ? new StoreUpgradeDiskFullError() : error;
  }
  return LATEST_SCHEMA_VERSION;
}
