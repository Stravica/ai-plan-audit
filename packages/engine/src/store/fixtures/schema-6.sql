-- The tables of store schema 6 as release 0.1.0 makes them: its six migration steps in order, kept as data so that a
-- schema 6 store can be made after the product has moved on. The number and the machine id are written by the test.
-- step 1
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
-- step 2
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  inputsHash TEXT NOT NULL,
  body TEXT NOT NULL,
  createdAt TEXT NOT NULL
);
-- step 3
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
-- step 4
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
-- step 5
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
INSERT INTO recordsWithNullableSession SELECT * FROM records;
DROP TABLE records;
ALTER TABLE recordsWithNullableSession RENAME TO records;
CREATE INDEX records_at ON records(at);
CREATE INDEX records_session ON records(sessionId);
-- step 6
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
