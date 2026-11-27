import assert from 'node:assert/strict';
import test from 'node:test';
import { exportDocument } from '../../../engine/src/export/index.js';
import { HTML_SHARE_SAFE_BY_DEFAULT, resolveFullSessionIds } from '../../../engine/src/html/index.js';
import type { Store, StoreRecord } from '../../../engine/src/store/index.js';
import { parseArgv } from '../parser.js';
import * as exportVerb from './export.js';

const record = (overrides: Partial<StoreRecord> = {}): StoreRecord => ({
  id: 'claude:message:request:0', vendor: 'claude', machineId: 'machine-a', accountId: null,
  sessionId: 'session-a', parentSessionId: null, projectKey: 'project-hash', model: 'claude-opus-5-5', tier: 'standard',
  inputTokens: 10, outputTokens: 20, cacheReadTokens: 3, cacheWrite5mTokens: 4, cacheWrite1hTokens: 5,
  reasoningTokens: 0, at: '2026-11-14T12:00:00.000Z', localDay: '2026-11-14', readerVersion: 'claude-2',
  sourceFile: 'source-hash', sourceOffset: 10, ...overrides,
});

const csvCell = (value: unknown): string => {
  const text = value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

test('HTML export derives an absent full session id choice from the engine default', () => {
  const parsed = parseArgv(['export', '--format', 'html']);
  assert.equal(parsed.fullSessionIds, undefined);
  assert.equal(resolveFullSessionIds(parsed.fullSessionIds), !HTML_SHARE_SAFE_BY_DEFAULT);
  assert.equal(resolveFullSessionIds(true), true);
});

test('filtered export streams a bounded query without a full records read and preserves bytes', async () => {
  const rows = [record(), record({ id: 'codex:response:2', vendor: 'codex', accountId: 'account-b', model: 'gpt-5.1-codex', at: '2026-11-15T12:00:00.000Z' })];
  let queries = 0;
  let fullReads = 0;
  const store = {
    schemaVersion: 3,
    machineId: 'machine-a',
    records: () => { fullReads += 1; throw new Error('full records read'); },
    iterateRecords: function* (query: { since?: string; until?: string; vendor?: string }) {
      queries += 1;
      assert.equal(query.since, '2026-11-14T00:00:00.000Z');
      assert.equal(query.until, '2026-11-15T23:59:59.999Z');
      assert.equal(query.vendor, 'claude');
      yield* rows.filter((item) => (!query.vendor || item.vendor === query.vendor)
        && (!query.since || Date.parse(item.at) >= Date.parse(query.since))
        && (!query.until || Date.parse(item.at) <= Date.parse(query.until)));
    },
  } as unknown as Store;
  const streamStoreExport = (exportVerb as unknown as { streamStoreExport?: (
    store: Store, format: 'json' | 'csv' | 'ndjson', all: boolean, filters: object, write: (chunk: string) => void
  ) => Promise<void> }).streamStoreExport;
  assert.equal(typeof streamStoreExport, 'function');
  if (!streamStoreExport) return;
  for (const format of ['json', 'csv', 'ndjson'] as const) {
    const chunks: string[] = [];
    await streamStoreExport(store, format, true, { since: '2026-11-14', until: '2026-11-15', vendor: 'claude' }, (chunk: string) => { chunks.push(chunk); });
    const actual = chunks.join('');
    const document = exportDocument([rows[0] as StoreRecord], 3, true, 'machine-a');
    const expected = format === 'json' ? JSON.stringify(document)
      : format === 'ndjson' ? document.records.map((item) => JSON.stringify(item)).join('\n')
      : [Object.keys(document.records[0] ?? {}).join(','), ...document.records.map((item) => Object.keys(item).map((column) => csvCell(item[column as keyof typeof item])).join(','))].join('\r\n');
    assert.equal(actual, expected, format);
  }
  assert.equal(queries, 3);
  assert.equal(fullReads, 0);
});

test('streamed export waits for writer backpressure before the next chunk', async () => {
  const events: string[] = [];
  let release!: () => void;
  const drained = new Promise<void>((resolve) => { release = resolve; });
  let writes = 0;
  const store = {
    schemaVersion: 4, machineId: 'machine-a',
    iterateRecords: function* () { yield record(); },
  } as unknown as Store;
  const run = exportVerb.streamStoreExport(store, 'json', true, {}, async (chunk) => {
    writes += 1; events.push(chunk);
    if (writes === 1) await drained;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 1);
  release();
  await run;
  assert.ok(writes > 1);
  assert.equal(events.join(''), JSON.stringify(exportDocument([record()], 4, true, 'machine-a')));
});
