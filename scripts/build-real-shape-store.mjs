import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import BetterSqlite3 from 'better-sqlite3';

const [outputArgument, scaleArgument = '1'] = process.argv.slice(2);
const scale = Number(scaleArgument);
if (!outputArgument || !Number.isFinite(scale) || scale <= 0 || scale > 1) {
  throw new Error('usage: node scripts/build-real-shape-store.mjs <store-folder> [scale]');
}

const scriptFolder = path.dirname(fileURLToPath(import.meta.url));
const parameters = JSON.parse(await readFile(path.join(scriptFolder, 'real-shape-store.json'), 'utf8'));
const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href);
const DAY_MS = 86_400_000;
const start = Date.parse('2026-01-01T00:00:00.000Z');
const span = 64 * DAY_MS - 1_000;
const machineId = '00000000-0000-4000-8000-000000000127';
const accountId = createHash('sha256').update('synthetic-account').digest('hex');

const scaled = (value) => value === 0 ? 0 : Math.max(1, Math.round(value * scale));
const fixedText = (prefix, index, length) => {
  const suffix = index.toString(36);
  if (prefix.length + suffix.length > length) throw new Error(`cannot fit ${prefix} in ${length} bytes`);
  return `${prefix}${suffix.padStart(length - prefix.length, '0')}`;
};
const hash = (value) => createHash('sha256').update(value).digest('hex');
const atIndex = (index, count) => new Date(start + Math.floor(index * span / Math.max(1, count - 1))).toISOString();
const percentile = (values, fraction) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) * fraction)] ?? 0;
};
const textOfLength = (type, ordinal, length) => {
  const empty = JSON.stringify({ type, ordinal, synthetic: '' });
  if (empty.length > length) throw new Error(`envelope base is longer than ${length}`);
  const value = JSON.stringify({ type, ordinal, synthetic: 'x'.repeat(length - empty.length) });
  if (Buffer.byteLength(value) !== length) throw new Error(`envelope is ${Buffer.byteLength(value)} bytes, expected ${length}`);
  return value;
};

function sessionCounts(totalRecords, sessionCount, median, p99) {
  const counts = Array.from({ length: sessionCount }, () => median);
  const highCount = Math.max(1, Math.ceil(sessionCount * 0.02));
  for (let index = sessionCount - highCount; index < sessionCount; index += 1) counts[index] = p99;
  let remaining = totalRecords - counts.reduce((sum, value) => sum + value, 0);
  const firstUpper = Math.ceil(sessionCount / 2);
  let index = firstUpper;
  while (remaining > 0) {
    if (index >= sessionCount - highCount) index = firstUpper;
    const room = p99 - 1 - counts[index];
    const add = Math.min(remaining, Math.max(0, room));
    counts[index] += add;
    remaining -= add;
    index += 1;
    if (add === 0 && index === firstUpper) throw new Error('session distribution cannot hold the record count');
  }
  if (remaining < 0) throw new Error('session distribution exceeds the record count');
  return counts;
}

function envelopeLength(vendor, provider, index, count) {
  const fraction = index / count;
  if (fraction < 0.5) return provider.envelope.p50;
  if (vendor === 'claude' && fraction < 0.985) return parameters.tables.rawEvents.textColumns.envelope.p50;
  if (fraction < 0.985) return provider.envelope.p50 + Math.round((provider.envelope.p99 - provider.envelope.p50) * 0.31);
  if (fraction < 0.995) return provider.envelope.p99;
  return provider.envelope.max;
}

function tableRows(database) {
  return Object.fromEntries(Object.keys(parameters.tables).map((table) => [table,
    Number(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)]));
}

function histogramPercentiles(database, table, column, where = '', values = []) {
  const rows = database.prepare(`SELECT LENGTH(${column}) AS length, COUNT(*) AS count FROM ${table} ${where} GROUP BY LENGTH(${column}) ORDER BY length`).all(...values);
  const total = rows.reduce((sum, row) => sum + Number(row.count), 0);
  const valueAt = (fraction) => {
    const rank = Math.floor((total - 1) * fraction);
    let seen = 0;
    for (const row of rows) {
      seen += Number(row.count);
      if (seen > rank) return Number(row.length);
    }
    return 0;
  };
  return { p50: valueAt(0.5), p99: valueAt(0.99) };
}

const store = await engine.openStore({ storeOverride: path.resolve(outputArgument) });
const database = new BetterSqlite3(store.path);
database.pragma('journal_mode = WAL');
database.pragma('synchronous = OFF');

try {
  const insertMeta = database.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
  database.transaction(() => {
    insertMeta.run('machineId', machineId);
    insertMeta.run('firstRun', '2026-01-01T00:00:00.000Z');
    insertMeta.run('installId', fixedText('install-', parameters.seed, 36));
    insertMeta.run('codexBusyLogs', '0');
  })();

  const providers = Object.entries(parameters.providers);
  const providerData = new Map();
  for (const [vendor, provider] of providers) {
    const recordCount = scaled(provider.records);
    const sessionCount = scaled(provider.sessions);
    const rawCount = scaled(provider.rawEvents);
    const rawSourceCount = scaled(provider.rawSourceFiles);
    const recordSourceCount = Math.min(rawSourceCount, scaled(provider.recordSourceFiles));
    const projectCount = scaled(provider.projects);
    providerData.set(vendor, {
      ...provider, recordCount, sessionCount, rawCount, rawSourceCount, recordSourceCount, projectCount,
      sessionCounts: sessionCounts(recordCount, sessionCount, provider.recordsPerSession.p50, provider.recordsPerSession.p99),
      rawSources: Array.from({ length: rawSourceCount }, (_, index) => hash(`synthetic-${vendor}-source-${index}`)),
    });
  }

  const projectCount = scaled(parameters.projects);
  const projects = Array.from({ length: projectCount }, (_, index) => hash(`synthetic-project-${index}`));
  const models = Array.from({ length: 16 }, (_, index) => fixedText('synthetic-', index, index < 14 ? 15 : 17));
  const parentSessions = Array.from({ length: Math.max(1, scaled(58)) }, (_, index) => fixedText('parent-', index, 36));
  const totalRecords = [...providerData.values()].reduce((sum, provider) => sum + provider.recordCount, 0);
  const totalRawEvents = [...providerData.values()].reduce((sum, provider) => sum + provider.rawCount, 0);
  const insertRecord = database.prepare(`INSERT INTO records
    (id, vendor, machineId, accountId, sessionId, parentSessionId, projectKey, model, tier,
      inputTokens, outputTokens, cacheReadTokens, cacheWrite5mTokens, cacheWrite1hTokens, reasoningTokens,
      at, localDay, readerVersion, sourceFile, sourceOffset)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let globalRecord = 0;
  database.transaction(() => {
    for (const [vendor, provider] of providerData) {
      let localRecord = 0;
      for (let session = 0; session < provider.sessionCounts.length; session += 1) {
        const sessionId = vendor === 'claude'
          ? fixedText('c-session-', session, 17)
          : fixedText('codex-session-', session, 36);
        for (let inSession = 0; inSession < provider.sessionCounts[session]; inSession += 1) {
          const at = atIndex(globalRecord, totalRecords);
          const sourceFile = provider.rawSources[localRecord % provider.recordSourceCount];
          const projectBase = vendor === 'claude' ? 0 : Math.max(0, projectCount - provider.projectCount);
          const projectKey = projects[projectBase + (session % provider.projectCount)];
          const hasAccount = vendor === 'codex' && localRecord < scaled(3287);
          insertRecord.run(
            fixedText(`${vendor[0]}-`, localRecord, vendor === 'claude' ? 66 : 70), vendor, machineId,
            hasAccount ? accountId : null, sessionId,
            vendor === 'claude' && localRecord < scaled(108429) ? parentSessions[session % parentSessions.length] : null,
            projectKey, models[(session + inSession) % models.length], localRecord % 200 === 0 ? 'fast' : 'standard',
            10 + localRecord % 211, 2 + localRecord % 67, localRecord % 101, localRecord % 23, localRecord % 17,
            localRecord % 31, at, at.slice(0, 10), vendor === 'claude' ? 'claude-2' : 'codex-2', sourceFile,
            localRecord * 2,
          );
          localRecord += 1;
          globalRecord += 1;
        }
      }
    }
  })();

  const insertRaw = database.prepare(`INSERT INTO rawEvents
    (vendor, sourceFile, sourceOffset, sniffedVersion, readerVersion, eventKind, becameRecord, envelope)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  database.transaction(() => {
    for (const [vendor, provider] of providerData) {
      for (let index = 0; index < provider.rawCount; index += 1) {
        const becameRecord = index < provider.recordCount;
        const sourceFile = becameRecord
          ? provider.rawSources[index % provider.recordSourceCount]
          : provider.rawSources[index % provider.rawSourceCount];
        const eventKind = vendor === 'codex' && index >= provider.rawCount - Math.ceil(totalRawEvents * 0.012)
          ? 'response_item/custom_tool_call_output'
          : vendor === 'claude' ? 'attachment' : 'world_state';
        insertRaw.run(vendor, sourceFile, becameRecord ? index * 2 : index * 2 + 1, 'syn0001',
          vendor === 'claude' ? 'claude-2' : 'codex-2', eventKind, becameRecord ? 1 : 0,
          textOfLength(eventKind, index, envelopeLength(vendor, provider, index, provider.rawCount)));
      }
    }
  })();

  const allSources = [...providerData.values()].flatMap((provider) => provider.rawSources);
  allSources.push(hash('synthetic-extra-source'));
  const cursorCount = scaled(parameters.tables.cursors.rows);
  const insertCursor = database.prepare('INSERT INTO cursors(sourceFile, size, mtime, byteOffset, readerVersion) VALUES (?, ?, ?, ?, ?)');
  database.transaction(() => {
    for (let index = 0; index < cursorCount; index += 1) {
      insertCursor.run(allSources[index % allSources.length], index * 10_003, start + index * 1_003, index * 9_997,
        index < Math.round(cursorCount * 0.78) ? 'claude-2' : 'codex-2');
    }
  })();

  const insertReceipt = database.prepare('INSERT INTO receipts(id, inputsHash, body, createdAt) VALUES (?, ?, ?, ?)');
  database.transaction(() => {
    const receiptCount = scaled(parameters.tables.receipts.rows);
    for (let index = 0; index < receiptCount; index += 1) {
      const length = index < Math.ceil(receiptCount / 2) ? 1177 : 1220;
      insertReceipt.run(fixedText('receipt-', index, 26), fixedText('input-', index, 24),
        textOfLength('synthetic-receipt', index, length), atIndex(index, receiptCount));
    }
  })();

  const insertQuota = database.prepare(`INSERT INTO quotaObservations
    (quotaObservationId, vendor, machineId, accountId, windowLabel, windowMinutes, usedPercent, resetsAt, observedAt, scope, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let quotaIndex = 0;
  database.transaction(() => {
    for (const [windowLabel, window] of Object.entries(parameters.quotaWindows)) {
      const count = scaled(window.rows);
      const windowMs = window.minutes * 60_000;
      for (let index = 0; index < count; index += 1) {
        const observedAt = atIndex(index, count);
        const observedMs = Date.parse(observedAt);
        const resetMs = windowMs > 0 ? start + (Math.floor((observedMs - start) / windowMs) + 1) * windowMs : observedMs;
        const usedPercent = windowMs > 0 ? Math.floor(((observedMs - start) % windowMs) / windowMs * 101) : 0;
        insertQuota.run(fixedText('quota-', quotaIndex, 34), 'codex', machineId,
          quotaIndex < scaled(3292) ? accountId : null, windowLabel, window.minutes, usedPercent,
          new Date(resetMs).toISOString(), observedAt, 'all-models', 'rollout');
        quotaIndex += 1;
      }
    }
  })();

  database.pragma('wal_checkpoint(TRUNCATE)');
  const targetSize = Math.round(parameters.file.sizeBytes * scale);
  let currentSize = (await stat(store.path)).size;
  if (currentSize < targetSize * 0.9) {
    const paddingRows = Math.max(1, Math.floor(scaled(parameters.tables.rawEvents.rows) * 0.002));
    const extra = Math.ceil((targetSize * 0.95 - currentSize) / paddingRows);
    const rows = database.prepare(`SELECT vendor, sourceFile, sourceOffset, eventKind, LENGTH(envelope) AS length
      FROM rawEvents ORDER BY LENGTH(envelope) DESC, vendor, sourceFile, sourceOffset LIMIT ?`).all(paddingRows);
    const update = database.prepare('UPDATE rawEvents SET envelope = ? WHERE vendor = ? AND sourceFile = ? AND sourceOffset = ?');
    database.transaction(() => {
      rows.forEach((row, index) => update.run(textOfLength(row.eventKind, index, Number(row.length) + extra),
        row.vendor, row.sourceFile, row.sourceOffset));
    })();
    database.pragma('wal_checkpoint(TRUNCATE)');
    currentSize = (await stat(store.path)).size;
  }

  const rowsByTable = tableRows(database);
  const envelope = Object.fromEntries([...providerData.keys()].map((vendor) => [vendor,
    histogramPercentiles(database, 'rawEvents', 'envelope', 'WHERE vendor = ?', [vendor])]));
  envelope.all = histogramPercentiles(database, 'rawEvents', 'envelope');
  const recordsPerSession = Object.fromEntries([...providerData.keys()].map((vendor) => {
    const counts = database.prepare('SELECT COUNT(*) AS count FROM records WHERE vendor = ? GROUP BY sessionId').all(vendor)
      .map((row) => Number(row.count));
    return [vendor, { p50: percentile(counts, 0.5), p99: percentile(counts, 0.99) }];
  }));
  const sessions = Object.fromEntries([...providerData.keys()].map((vendor) => [vendor,
    Number(database.prepare('SELECT COUNT(DISTINCT sessionId) AS count FROM records WHERE vendor = ?').get(vendor).count)]));
  const quotaWindows = Object.fromEntries(database.prepare('SELECT windowLabel, COUNT(*) AS count FROM quotaObservations GROUP BY windowLabel').all()
    .map((row) => [row.windowLabel, Number(row.count)]));
  const observationBounds = database.prepare('SELECT MIN(observedAt) AS first, MAX(observedAt) AS last FROM quotaObservations').get();
  const observationWindowRecords = Number(database.prepare('SELECT COUNT(*) AS count FROM records WHERE at >= ? AND at <= ?')
    .get(observationBounds.first, observationBounds.last).count);
  const lastDay = database.prepare('SELECT MAX(localDay) AS day FROM records').get().day;
  const lastDayMs = Date.parse(`${lastDay}T00:00:00.000Z`);
  const sevenDay = { since: new Date(lastDayMs - 6 * DAY_MS).toISOString().slice(0, 10), until: lastDay };
  const summary = {
    scale, tables: rowsByTable, envelope, recordsPerSession, sessions,
    sessionTotal: Object.values(sessions).reduce((sum, value) => sum + value, 0),
    projects: Number(database.prepare('SELECT COUNT(DISTINCT projectKey) AS count FROM records').get().count),
    observationWindowRecords, quotaWindows, sizeBytes: currentSize, sevenDay,
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
} finally {
  database.close();
  await store.close();
}
