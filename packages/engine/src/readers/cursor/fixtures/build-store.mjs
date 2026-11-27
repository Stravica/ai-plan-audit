import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const fixture = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', '3.30.14', 'home',
  'User', 'globalStorage');
const composerIds = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000004',
];
const bubbleIds = [
  '10000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000003',
];
const epoch = (value) => Date.parse(value);

function conversation(composerId, createdAt, lastUpdatedAt, checkpointAt, modelName, contextTokensUsed, status) {
  return {
    composerId,
    createdAt: epoch(createdAt),
    lastUpdatedAt: epoch(lastUpdatedAt),
    conversationCheckpointLastUpdatedAt: epoch(checkpointAt),
    modelConfig: { modelName },
    contextTokensUsed,
    status,
    usageData: {},
  };
}

function bubble(composerId, bubbleId, createdAt, modelName, type) {
  return {
    bubbleId,
    type,
    createdAt,
    modelInfo: { modelName },
    tokenCount: { inputTokens: 0, outputTokens: 0 },
    text: 'Synthetic planted conversation text.',
    composerId,
  };
}

const rows = [
  {
    conversation: conversation(composerIds[0], '2026-11-10T09:15:30.000Z', '2026-11-10T09:16:15.000Z',
      '2026-11-10T09:16:30.000Z', 'synthetic-model-a', 132, 'completed'),
    bubble: bubble(composerIds[0], bubbleIds[0], '2026-11-10T09:16:20.000Z', 'synthetic-model-a', 1),
  },
  {
    conversation: conversation(composerIds[1], '2026-11-10T09:16:45.000Z', '2026-11-10T09:21:15.000Z',
      '2026-11-10T09:21:20.000Z', 'synthetic-model-b', 999, 'completed'),
    bubble: bubble(composerIds[1], bubbleIds[1], '2026-11-10T09:21:30.000Z', 'synthetic-model-b', 1),
  },
  {
    conversation: conversation(composerIds[2], '2026-11-10T09:16:50.000Z', '2026-11-10T09:17:05.000Z',
      '2026-11-10T09:17:10.000Z', 'synthetic-model-c', 154, 'aborted'),
    bubble: bubble(composerIds[2], bubbleIds[2], '2026-11-10T09:17:05.000Z', 'synthetic-model-c', 1),
  },
  {
    conversation: conversation(composerIds[3], '2026-11-10T10:00:00.000Z', '2026-11-10T10:05:00.000Z',
      '2026-11-10T10:05:00.000Z', 'synthetic-model-d', 0, 'completed'),
  },
];

const temporary = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-cursor-fixture-'));
const source = path.join(temporary, 'state.vscdb');
const database = new Database(source);
try {
  database.pragma('journal_mode = WAL');
  database.pragma('wal_autocheckpoint = 0');
  database.exec(`
    CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE composerHeaders(
      composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER,
      isArchived INTEGER, isSubagent INTEGER, recency INTEGER, checkpointAt INTEGER,
      subagentTypeName TEXT, value BLOB
    );
  `);
  const putItem = database.prepare('INSERT INTO ItemTable(key, value) VALUES (?, ?)');
  const putDisk = database.prepare('INSERT INTO cursorDiskKV(key, value) VALUES (?, ?)');
  const putHeader = database.prepare(`INSERT INTO composerHeaders
    (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, checkpointAt, subagentTypeName, value)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertRow = (row) => {
    const item = row.conversation;
    putDisk.run(`composerData:${item.composerId}`, JSON.stringify(item));
    putHeader.run(item.composerId, 'synthetic-workspace', item.createdAt, item.lastUpdatedAt, 0, 0, item.lastUpdatedAt,
      item.conversationCheckpointLastUpdatedAt, null, JSON.stringify({ contextUsagePercent: 7 }));
    if (row.bubble) putDisk.run(`bubbleId:${item.composerId}:${row.bubble.bubbleId}`, JSON.stringify(row.bubble));
  };
  database.transaction(() => {
    putItem.run('cursorAuth/accessToken', 'synthetic-access-token');
    putItem.run('cursorAuth/cachedEmail', 'user@example.com');
    insertRow(rows[0]);
  })();
  database.pragma('wal_checkpoint(TRUNCATE)');
  database.transaction(() => {
    for (const row of rows.slice(1)) insertRow(row);
    for (let index = 0; index < 3; index += 1) {
      const item = rows[index].conversation;
      const ai = bubble(item.composerId, `20000000-0000-4000-8000-00000000000${index + 1}`,
        new Date(item.lastUpdatedAt).toISOString(), item.modelConfig.modelName, 2);
      putDisk.run(`bubbleId:${item.composerId}:${ai.bubbleId}:1`, JSON.stringify(ai));
    }
  })();
  await mkdir(fixture, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) await copyFile(`${source}${suffix}`, path.join(fixture, `state.vscdb${suffix}`));
} finally {
  database.close();
  await rm(temporary, { recursive: true, force: true });
}
