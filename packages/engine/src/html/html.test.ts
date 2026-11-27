import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeQuotaObservation } from '../quota/index.js';
import { makeReceipt } from '../receipts/index.js';
import { buildReport, readReportData, type ReportOptions } from '../report.js';
import { buildHtmlReport } from './index.js';
import * as htmlModule from './index.js';
import { openStore, recordContent, type Store, type StoreRecord } from '../store/index.js';

let folder = '';
let html = '';
let stderr = '';
let status: number | null = null;

// Synthetic fixture using the aiplanaudit.report.v1 document and current StoreRecord shape.
const stripTags = (value: string): string => value.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
const element = (id: string): string => new RegExp(`<([a-z]+)[^>]+id="${id}"[^>]*>([\\s\\S]*?)<\\/\\1>`).exec(html)?.[2] ?? '';
const reportJson = (): { schema: string; rows: Array<Record<string, unknown>>; coverage: Record<string, unknown>; receiptId?: string } => {
  const source = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '{}';
  return JSON.parse(source) as { schema: string; rows: Array<Record<string, unknown>>; coverage: Record<string, unknown>; receiptId?: string };
};
const occurrences = (pattern: RegExp): number => [...html.matchAll(pattern)].length;

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-html-test-'));
  const storeFolder = path.join(folder, 'store');
  const store = await openStore({ storeOverride: storeFolder });
  const days = ['2026-09-28', '2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26'];
  for (const [index, day] of days.entries()) {
    const vendor = index === 4 ? 'claude' : 'codex';
    const record: StoreRecord = {
      id: `${vendor}:html:${index}`, vendor, machineId: store.machineId, accountId: vendor === 'codex' ? 'synthetic-account' : null,
      sessionId: index === 4 ? 'private-child-session' : `private-root-session-${index}`,
      parentSessionId: index === 4 ? 'private-missing-parent' : null, projectKey: null,
      model: vendor === 'claude' ? 'claude-opus-4-1' : 'gpt-5', tier: 'standard',
      inputTokens: 100 + index * 20, outputTokens: 10 + index, cacheReadTokens: index * 5,
      cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: vendor === 'codex' ? index : 0,
      at: `${day}T12:00:00.000Z`, localDay: day, readerVersion: `${vendor}-synthetic`,
      sourceFile: `synthetic-source-${index}`, sourceOffset: index + 1,
    };
    store.insertRecord(record);
  }
  const observations = ['2026-09-27', '2026-10-04', '2026-10-11', '2026-10-14', '2026-10-18', '2026-10-25', '2026-11-01'];
  for (const [index, day] of observations.entries()) {
    store.insertQuotaObservation(makeQuotaObservation({
      vendor: 'codex', machineId: store.machineId, accountId: 'synthetic-account', windowLabel: '7d', windowMinutes: 10_080,
      usedPercent: index === 3 ? 5 : index > 3 ? 10 + (index - 3) * 5 : 10 + index * 5,
      resetsAt: index < 3 ? '2026-12-01T00:00:00.000Z' : '2026-12-08T00:00:00.000Z', observedAt: `${day}T18:00:00.000Z`,
      scope: 'all-models', source: 'rollout',
    }));
  }
  await store.close();
  const cli = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
  const result = spawnSync(process.execPath, [cli, 'export', '--format', 'html', '--store', storeFolder], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'UTC', HOME: folder, USERPROFILE: folder, CLAUDE_CONFIG_DIR: path.join(folder, 'claude'),
      CODEX_HOME: path.join(folder, 'codex'), AIPLANAUDIT_HOME: storeFolder },
  });
  html = result.stdout;
  stderr = result.stderr;
  status = result.status;
});

after(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });

test('layout check 01: sections follow the binding order without scripts', () => {
  assert.equal(status, 0, stderr);
  const positions = ['overview', 'activity', 'totals', 'cache', 'quota', 'rates', 'tree', 'reconcile'].map((id) => html.indexOf(`id="${id}"`));
  assert.ok(positions.every((value) => value >= 0));
  assert.deepEqual(positions, [...positions].sort((left, right) => left - right));
  assert.ok(html.indexOf('class="footer') > (positions.at(-1) ?? 0));
});

test('layout check 02: opening evidence has the compact flat-surface preconditions', () => {
  assert.match(html, /<h1 id="report-title">Usage and API value<\/h1>/);
  assert.match(html, /#coverage-top|id="coverage-top"/);
  assert.match(html, /id="receipt-top"/);
  assert.match(html, /\.document\s*\{[^}]*background: var\(--sv-surface\)/);
  assert.doesNotMatch(html, /box-shadow|linear-gradient/);
});

test('layout check 03: overview keeps three independent measures', () => {
  assert.equal(occurrences(/class="metric"/g), 3);
  for (const label of ['API value', 'Quota percent', 'Subscription']) assert.match(html, new RegExp(`>${label}<`));
  assert.match(html, /See windows/);
  assert.match(html, /aria-label="No subscription data">-</);
  assert.match(html, /No data/);
});

test('an empty HTML report says No data and has no zero money cell', async () => {
  const empty = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-empty-html-'));
  try {
    const store = await openStore({ storeOverride: empty });
    const result = buildHtmlReport(store, {}, new Date('2026-11-15T00:00:00.000Z'));
    assert.match(result.html, /<dt>API value<\/dt>[\s\S]*?No data/);
    assert.doesNotMatch(result.html, /class="money mono">0\.000000/);
    await store.close();
  } finally { await rm(empty, { recursive: true, force: true }); }
});

test('rate charts keep the stated six-unit y mapping when the report maximum changes', async () => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-rate-html-'));
  try {
    const store = await openStore({ storeOverride: scoped });
    for (const [scope, tokens] of [['model-a', 10], ['model-b', 9], ['model-c', 12]] as const) {
      for (const [hour, usedPercent] of [[10, 10], [12, scope === 'model-a' ? 13 : 11]] as const) {
        store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId, accountId: scope,
          windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt: '2026-11-14T20:00:00.000Z',
          observedAt: `2026-11-14T${hour}:00:00.000Z`, scope, source: 'rollout' }));
      }
      store.insertRecord({ id: scope, vendor: 'codex', machineId: store.machineId, accountId: scope, sessionId: scope,
        parentSessionId: null, projectKey: null, model: scope, tier: 'standard', inputTokens: tokens, outputTokens: 0,
        cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
        at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'codex-1',
        sourceFile: 'synthetic', sourceOffset: tokens });
    }
    const result = buildHtmlReport(store, {}, new Date('2026-11-15T00:00:00.000Z'));
    assert.match(result.html, />3\.3333333333333335<\/td>/);
    assert.match(result.html, /model-b[\s\S]*?aria-label="2026-W46 9 tokens per quota percent"[\s\S]*?cy="136\.00"/);
    await store.close();
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('rate charts keep real token values inside the plot', async () => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-rate-scale-html-'));
  try {
    const store = await openStore({ storeOverride: scoped });
    try {
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
        accountId: 'synthetic-account', windowLabel: '5h', windowMinutes: 300, usedPercent: 10,
        resetsAt: '2026-11-14T20:00:00.000Z', observedAt: '2026-11-14T10:00:00.000Z',
        scope: 'all-models', source: 'rollout' }));
      store.insertRecord({ id: 'high-rate', vendor: 'codex', machineId: store.machineId,
        accountId: 'synthetic-account', sessionId: 'high-rate', parentSessionId: null, projectKey: null,
        model: 'gpt-5', tier: 'standard', inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0,
        cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
        at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'codex-1',
        sourceFile: 'synthetic', sourceOffset: 1 });
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
        accountId: 'synthetic-account', windowLabel: '5h', windowMinutes: 300, usedPercent: 11,
        resetsAt: '2026-11-14T20:00:00.000Z', observedAt: '2026-11-14T12:00:00.000Z',
        scope: 'all-models', source: 'rollout' }));

      const result = buildHtmlReport(store, {}, new Date('2026-11-15T00:00:00.000Z'));
      const points = [...result.html.matchAll(/class="rate-point"[\s\S]*?<circle[^>]+cy="([^"]+)"/g)]
        .map((match) => Number(match[1]));
      assert.ok(points.length > 0);
      assert.ok(points.every((point) => point >= 0 && point <= 240), `rate point outside plot: ${points.join(', ')}`);
    } finally { await store.close(); }
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('HTML rate panels sort by vendor then window length across weeks', async () => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-rate-week-order-html-'));
  try {
    const store = await openStore({ storeOverride: scoped });
    try {
      for (const [windowLabel, windowMinutes, observedAt, usedPercent] of [
        ['7d', 10_080, '2026-02-23T00:00:00.000Z', 10],
        ['7d', 10_080, '2026-02-23T01:00:00.000Z', 20],
        ['5h', 300, '2026-03-04T00:00:00.000Z', 30],
        ['5h', 300, '2026-03-04T01:00:00.000Z', 40],
      ] as const) store.insertQuotaObservation(makeQuotaObservation({
        vendor: 'codex', machineId: store.machineId, accountId: 'synthetic-account', windowLabel, windowMinutes,
        usedPercent, resetsAt: '2026-03-06T00:00:00.000Z', observedAt, scope: 'all-models', source: 'rollout',
      }));
      const result = buildHtmlReport(store, { since: '2026-02-20', until: '2026-03-05', timeZone: 'UTC' },
        new Date('2026-03-05T23:59:59.999Z'));
      const fiveHour = result.html.indexOf('id="rate-codex-5h"');
      const sevenDay = result.html.indexOf('id="rate-codex-7d"');
      assert.ok(fiveHour >= 0 && sevenDay >= 0, 'both Codex rate panels must be present');
      assert.ok(fiveHour < sevenDay, '5h rate panel must precede the 7d rate panel');
    } finally { await store.close(); }
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

const RATE_ORDER_ZONE_CHILD = 'AIPLANAUDIT_RATE_ORDER_ZONE_CHILD';

test('seven-day HTML keeps the 5h rate panel before the 7d panel', async () => {
  if (process.env[RATE_ORDER_ZONE_CHILD] !== '1') {
    const testFile = fileURLToPath(import.meta.url);
    const childEnvironment = { ...process.env };
    delete childEnvironment.NODE_TEST_CONTEXT;
    for (const zone of ['UTC', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles']) {
      const child: SpawnSyncReturns<string> = spawnSync(process.execPath,
        ['--test', '--test-name-pattern=^seven-day HTML keeps the 5h rate panel before the 7d panel$', testFile], {
          encoding: 'utf8',
          env: { ...childEnvironment, TZ: zone, [RATE_ORDER_ZONE_CHILD]: '1' },
        });
      assert.equal(child.status, 0, `rate panel order failed in ${zone}\n${child.stdout}\n${child.stderr}`);
    }
    return;
  }
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-rate-order-html-'));
  try {
    const store = await openStore({ storeOverride: scoped });
    try {
      for (const [windowLabel, windowMinutes, observedAt, usedPercent] of [
        ['5h', 300, '2026-03-02T00:00:00.000Z', 10],
        ['7d', 10_080, '2026-03-02T01:00:00.000Z', 20],
        ['7d', 10_080, '2026-03-02T02:00:00.000Z', 30],
        ['5h', 300, '2026-03-04T00:00:00.000Z', 40],
      ] as const) store.insertQuotaObservation(makeQuotaObservation({
        vendor: 'codex', machineId: store.machineId, accountId: 'synthetic-account', windowLabel, windowMinutes,
        usedPercent, resetsAt: '2026-03-06T00:00:00.000Z', observedAt, scope: 'all-models', source: 'rollout',
      }));
      const result = buildHtmlReport(store, { since: '2026-02-27', until: '2026-03-05' },
        new Date('2026-03-05T23:59:59.999Z'));
      const fiveHour = result.html.indexOf('id="rate-codex-5h"');
      const sevenDay = result.html.indexOf('id="rate-codex-7d"');
      assert.ok(fiveHour >= 0 && sevenDay >= 0, 'both Codex rate panels must be present');
      assert.ok(fiveHour < sevenDay, '5h rate panel must precede the 7d rate panel');
    } finally { await store.close(); }
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('layout check 04: model summary uses report values and an external unpriced key', () => {
  assert.match(element('model-summary'), /claude-opus-4-1/);
  assert.match(element('model-summary'), /gpt-5/);
  assert.match(element('unpriced-state'), /Unpriced[\s\S]*-/);
  assert.match(html, /recorded models are priced|unpriced models are listed/i);
});

test('layout check 05: coverage and receipt repeat without truncation', () => {
  assert.equal(stripTags(element('coverage-top')), stripTags(element('coverage-bottom')));
  assert.equal(stripTags(element('receipt-top')), stripTags(element('receipt-bottom')));
  assert.match(stripTags(element('receipt-top')), /^receipt r-[0-9a-f]{24}$/);
  assert.match(html, /\.coverage[^}]*overflow-wrap: anywhere/);
});

test('layout check 06: binding report tokens are embedded byte for byte', async () => {
  const tokens = await readFile(path.resolve('packages', 'engine', 'src', 'html', 'report-tokens.css'), 'utf8');
  const embedded = /<style id="report-tokens">([\s\S]*?)<\/style>/.exec(html)?.[1];
  assert.equal(embedded, tokens);
});

test('layout check 07: prose and numerical stacks are separated', () => {
  assert.match(html, /font-family: var\(--sv-font\)/);
  assert.match(html, /\.mono[^}]*font-family: var\(--sv-mono\)/);
  assert.match(html, /thead th\.num[^}]*font-family: var\(--sv-font\)/);
  assert.doesNotMatch(html, /@font-face/);
});

test('layout check 08: document is self-contained and has no executable script', () => {
  assert.equal(occurrences(/<script\b/g), 1);
  assert.match(html, /<script type="application\/json" id="report-data">/);
  assert.doesNotMatch(html, /<(?:link|iframe)\b|\b(?:src|srcset)="|@import|url\(|fetch\s*\(/i);
  for (const href of html.matchAll(/href="([^"]+)"/g)) assert.match(href[1] ?? '', /^#/);
});

test('layout check 09: embedded report retains schema money coverage rows and receipt', () => {
  const report = reportJson();
  assert.equal(report.schema, 'aiplanaudit.report.v1');
  assert.equal(report.rows.length, 5);
  assert.equal('machineIds' in report.coverage, false);
  assert.equal('localMachineId' in report.coverage, false);
  assert.match(report.receiptId ?? '', /^r-[0-9a-f]{24}$/);
  assert.ok(report.rows.every((row) => (row.apiEquivalent as { currency?: string })?.currency === 'USD'));
  assert.ok(report.rows.every((row) => Number.isInteger((row.apiEquivalent as { microUnits?: number })?.microUnits)));
});

test('layout check 10: both unchanged inline brand logos have accessible wrapper geometry', () => {
  assert.match(html, /class="brand" role="img" aria-label="Stravica"/);
  assert.equal(occurrences(/<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 760 180"/g), 2);
  assert.match(html, /\.brand svg[^}]*width: 170px/);
  assert.match(html, /\.brand[^}]*padding: var\(--sv-space-3\)/);
  assert.doesNotMatch(element('overview').slice(0, 100), /href=/);
});

test('layout check 11: narrow layout prevents page overflow and confines table scrolling', () => {
  assert.match(html, /@media \(max-width: 700px\)/);
  assert.match(html, /\.table-scroll[^}]*overflow-x: auto/);
  assert.equal(occurrences(/class="table-scroll"/g), 3);
  assert.match(html, /overflow-wrap: anywhere/);
});

test('layout check 12: narrow typography and stack preconditions are present', () => {
  assert.match(html, /\.spread\s*\{\s*grid-template-columns: minmax\(0,1fr\)/);
  assert.match(html, /\.quota-times\s*\{\s*grid-column: 1 \/ -1/);
  assert.match(html, /\.metric dt, \.metric \.note[^}]*font-size: calc\(var\(--sv-body-size\) \/ 1\.2\)/);
  assert.match(html, /\.chart text[^}]*1\.111111/);
});

test('layout check 13: print forces light tokens and preserves evidence', () => {
  assert.match(html, /@media print/);
  assert.match(html, /@page \{ size: A4; margin: 12mm; \}/);
  assert.match(html, /\.contents \{ display: none; \}/);
  assert.match(html, /--sv-surface: #FFFFFF/);
  assert.ok(element('coverage-top') && element('receipt-top') && element('coverage-bottom'));
});

test('print rules constrain exact money cells inside the A4 table width', () => {
  assert.match(html, /@media print[\s\S]*?table \{[^}]*table-layout: fixed/);
  assert.match(html, /@media print[\s\S]*?\.money \{[^}]*font-size:/);
});

test('the visual tree is capped while full-id embedded session rows remain complete', async () => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-tree-limit-'));
  try {
    const store = await openStore({ storeOverride: scoped });
    for (let index = 0; index < 205; index += 1) store.insertRecord({
      id: `row-${index}`, vendor: 'codex', machineId: store.machineId, accountId: null, sessionId: `session-${index}`,
      parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 1, outputTokens: 0,
      cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
      at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'codex-1',
      sourceFile: 'synthetic', sourceOffset: index,
    });
    const result = buildHtmlReport(store, {}, new Date(), true);
    assert.match(result.html, /showing 200 of 205 sessions/);
    const embedded = JSON.parse(/id="report-data">([\s\S]*?)<\/script>/.exec(result.html)?.[1] ?? '{}') as { sessionRows?: unknown[] };
    assert.equal(embedded.sessionRows?.length, 205);
    await store.close();
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('HTML report avoids full records reads and repeated row scans', () => {
  const baseRecord: StoreRecord = { id: 'one', vendor: 'codex', machineId: 'machine', accountId: null,
    sessionId: 'session', parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 1,
    outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
    at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'codex-1', sourceFile: 'synthetic', sourceOffset: 1 };
  let fullReads = 0;
  const store = {
    machineId: 'machine', schemaVersion: 4,
    records: () => { fullReads += 1; throw new Error('full records read'); },
    iterateRecords: function* () { yield baseRecord; }, iterateRecordContentsById: function* () { yield recordContent(baseRecord); },
    rawEventAggregates: () => [], quotaObservations: () => [], iterateQuotaObservations: function* () {},
  } as unknown as Store;
  assert.doesNotThrow(() => buildHtmlReport(store));
  assert.equal(fullReads, 0);
});

test('streaming HTML folds a bounded iterator once and waits for writer backpressure', async () => {
  const baseRecord: StoreRecord = { id: 'one', vendor: 'codex', machineId: 'machine', accountId: null,
    sessionId: 'session', parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 1,
    outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
    at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'codex-1', sourceFile: 'synthetic', sourceOffset: 1 };
  let iterations = 0;
  let wholeWindowReads = 0;
  const store = {
    machineId: 'machine', schemaVersion: 4,
    queryRecords: () => { wholeWindowReads += 1; throw new Error('whole-window record query'); },
    iterateRecords: function* () { iterations += 1; yield baseRecord; },
    iterateRecordContentsById: function* () { yield recordContent(baseRecord); },
    rawEventAggregates: () => [], quotaObservations: () => [], iterateQuotaObservations: function* () {},
  } as unknown as Store;
  const streamHtmlReport = (htmlModule as unknown as { streamHtmlReport?: (store: Store, options: object,
    write: (chunk: string) => void | Promise<void>, now: Date) => Promise<unknown> }).streamHtmlReport;
  assert.equal(typeof streamHtmlReport, 'function');
  if (!streamHtmlReport) return;
  let release!: () => void;
  const drained = new Promise<void>((resolve) => { release = resolve; });
  const chunks: string[] = [];
  const running = streamHtmlReport(store, {}, async (chunk) => {
    chunks.push(chunk);
    if (chunks.length === 1) await drained;
  }, new Date('2026-11-15T00:00:00.000Z'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(chunks.length, 1);
  release();
  await running;
  assert.equal(iterations, 1);
  assert.equal(wholeWindowReads, 0);
  assert.ok(chunks.length > 2);
  const output = chunks.join('');
  assert.match(output, /id="report-data"/);
  assert.equal(JSON.parse(/id="report-data">([\s\S]*?)<\/script>/.exec(output)?.[1] ?? '{}').rows.length, 1);
});

test('streamed HTML and folded receipt preserve the buffered bytes and receipt identity', async () => {
  const store = await openStore({ storeOverride: path.join(folder, 'store'), readonly: true });
  try {
    const now = new Date('2026-11-15T00:00:00.000Z');
    const options: ReportOptions = { by: 'day', tree: false };
    const data = readReportData(store, options);
    const legacyDocument = buildReport(store, options, data);
    legacyDocument.generatedAt = now.toISOString();
    const legacyReceipt = makeReceipt(store, legacyDocument, options, data);
    const buffered = buildHtmlReport(store, {}, now);
    const streamHtmlReport = (htmlModule as unknown as { streamHtmlReport?: (selected: Store, filters: object,
      write: (chunk: string) => void | Promise<void>, generatedAt: Date) => Promise<{ receipt: unknown }> }).streamHtmlReport;
    assert.equal(typeof streamHtmlReport, 'function');
    if (!streamHtmlReport) return;
    const chunks: string[] = [];
    const streamed = await streamHtmlReport(store, {}, (chunk) => { chunks.push(chunk); }, now);
    assert.equal(chunks.join(''), buffered.html);
    assert.deepEqual(buffered.receipt, legacyReceipt);
    assert.deepEqual(streamed.receipt, legacyReceipt);
  } finally { await store.close(); }
});

test('HTML escapes hostile vendor values in tree and quota headings', () => {
  const hostile = '<script>alert(1)</script>';
  const baseRecord: StoreRecord = { id: 'hostile', vendor: hostile, machineId: 'machine', accountId: null,
    sessionId: 'session', parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 1,
    outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
    at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'synthetic-1', sourceFile: 'synthetic', sourceOffset: 1 };
  const observation = makeQuotaObservation({ vendor: 'codex', machineId: 'machine', accountId: null, windowLabel: '5h',
    windowMinutes: 300, usedPercent: 10, resetsAt: null, observedAt: '2026-11-14T12:00:00.000Z',
    scope: 'all-models', source: 'rollout' });
  const store = { machineId: 'machine', schemaVersion: 4, iterateRecords: function* () { yield baseRecord; },
    iterateRecordContentsById: function* () { yield recordContent(baseRecord); }, queryRecords: () => [baseRecord], rawEventAggregates: () => [],
    quotaObservations: () => [{ ...observation, vendor: hostile }],
    iterateQuotaObservations: function* () { yield { ...observation, vendor: hostile }; } } as unknown as Store;
  const report = buildHtmlReport(store);
  assert.doesNotMatch(report.html, /<script>alert\(1\)<\/script>/);
  assert.match(report.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('HTML export defaults to no session ids and the explicit form includes every id', async () => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-share-safe-'));
  try {
    const storeFolder = path.join(scoped, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    const sentinelMachineId = 'synthetic-machine-identifier';
    store.database.run("UPDATE meta SET value = ? WHERE key = 'machineId'", [sentinelMachineId]);
    store.insertRecord({
      id: 'synthetic-record', vendor: 'codex', machineId: sentinelMachineId, accountId: null,
      sessionId: 'sentinel-session-identifier', parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard',
      inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
      reasoningTokens: 0, at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'codex-1',
      sourceFile: 'synthetic-source', sourceOffset: 1,
    });
    await store.close();
    const cli = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
    const environment = { ...process.env, HOME: scoped, USERPROFILE: scoped, CLAUDE_CONFIG_DIR: path.join(scoped, 'claude'),
      CODEX_HOME: path.join(scoped, 'codex'), AIPLANAUDIT_HOME: storeFolder };
    const safe = spawnSync(process.execPath, [cli, 'export', '--format', 'html', '--store', storeFolder],
      { encoding: 'utf8', env: environment });
    const full = spawnSync(process.execPath, [cli, 'export', '--format', 'html', '--full-session-ids', '--store', storeFolder],
      { encoding: 'utf8', env: environment });
    assert.equal(safe.status, 0, safe.stderr);
    assert.equal(full.status, 0, full.stderr);
    assert.equal([...safe.stdout.matchAll(/sentinel-session-identifier/g)].length, 0);
    assert.equal([...full.stdout.matchAll(/sentinel-session-identifier/g)].length, 1);
    assert.equal([...safe.stdout.matchAll(new RegExp(sentinelMachineId, 'g'))].length, 0);
    assert.equal([...full.stdout.matchAll(new RegExp(sentinelMachineId, 'g'))].length, 2);
    const safeReport = JSON.parse(/id="report-data">([\s\S]*?)<\/script>/.exec(safe.stdout)?.[1] ?? '{}') as { rows: unknown[] };
    const fullReport = JSON.parse(/id="report-data">([\s\S]*?)<\/script>/.exec(full.stdout)?.[1] ?? '{}') as { rows: unknown[] };
    assert.deepEqual(safeReport.rows, fullReport.rows);
    assert.ok(safe.stdout.includes("This file contains daily, weekly and monthly usage totals and model summaries from this store. It also includes cache and idle-gap totals, quota windows, rate and drift, a subagent tree, coverage and a receipt id. Quota windows include percentages and reset times. Embedded report data includes machine ids in Cursor coverage. Session ids, prompts, paths and project names are not included."));
    assert.ok(full.stdout.includes("This file contains daily, weekly and monthly usage totals and model summaries from this store. It also includes cache and idle-gap totals, quota windows, rate and drift, a subagent tree, coverage and a receipt id. Quota windows include percentages and reset times. Session ids and parent session ids appear only in embedded report data, which also includes machine ids. Prompts, paths and project names are not included."));
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('HTML layout runner passes the fixture and any-store structural checks', async () => {
  const fixtureFile = path.join(folder, 'fixture-report.html');
  await writeFile(fixtureFile, html);
  const fixture = spawnSync(process.execPath, ['scripts/html-checks.mjs', fixtureFile], { encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);
  assert.equal(fixture.stdout.trim().split('\n').length, 30);
  assert.doesNotMatch(fixture.stdout, /fail/);

  const brokenFile = path.join(folder, 'broken-report.html');
  await writeFile(brokenFile, html.replace('id="overview"', 'id="removed-overview"'));
  const broken = spawnSync(process.execPath, ['scripts/html-checks.mjs', brokenFile], { encoding: 'utf8' });
  assert.equal(broken.status, 2, broken.stderr);
  assert.match(broken.stdout, /^check 01 fail structural$/m);
  assert.doesNotMatch(broken.stdout, /private-root|broken-report|aiplanaudit-html-test/);

  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-html-runner-'));
  try {
    const store = await openStore({ storeOverride: scoped });
    store.insertRecord({
      id: 'different-record', vendor: 'codex', machineId: store.machineId, accountId: null,
      sessionId: 'different-session', parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard',
      inputTokens: 7, outputTokens: 2, cacheReadTokens: 1, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
      reasoningTokens: 1, at: '2026-08-03T09:00:00.000Z', localDay: '2026-08-03', readerVersion: 'codex-1',
      sourceFile: 'different-source', sourceOffset: 1,
    });
    const nonFixtureFile = path.join(scoped, 'non-fixture-report.html');
    await writeFile(nonFixtureFile, buildHtmlReport(store, {}, new Date('2026-08-04T00:00:00.000Z')).html);
    await store.close();
    const nonFixture = spawnSync(process.execPath, ['scripts/html-checks.mjs', nonFixtureFile], { encoding: 'utf8' });
    assert.equal(nonFixture.status, 0, nonFixture.stderr);
    assert.doesNotMatch(nonFixture.stdout, /fail structural/);
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('seven-day unpriced export passes structural checks without weakening the priced fixture', async () => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-seven-day-html-'));
  try {
    const storeFolder = path.join(scoped, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    let sevenDayHtml = '';
    try {
      for (let index = 0; index < 7; index += 1) {
        const day = `2026-03-${String(index + 1).padStart(2, '0')}`;
        store.insertRecord({
          id: `unpriced-${index}`, vendor: 'codex', machineId: store.machineId, accountId: null,
          sessionId: `session-${index}`, parentSessionId: null, projectKey: null,
          model: 'synthetic-unpriced-model', tier: 'standard', inputTokens: 10 + index, outputTokens: 1,
          cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
          at: `${day}T12:00:00.000Z`, localDay: day, readerVersion: 'codex-synthetic',
          sourceFile: 'synthetic-source', sourceOffset: index + 1,
        });
      }
      const result = buildHtmlReport(store,
        { since: '2026-03-01', until: '2026-03-07', timeZone: 'UTC' }, new Date('2026-03-08T00:00:00.000Z'));
      assert.equal(result.document.rows.length, 7);
      assert.ok(result.document.rows.every((row) => row.apiEquivalent === null));
      sevenDayHtml = result.html;
    } finally { await store.close(); }

    const environment = { ...process.env, TZ: 'UTC', HOME: scoped, USERPROFILE: scoped,
      CLAUDE_CONFIG_DIR: path.join(scoped, 'claude'), CODEX_HOME: path.join(scoped, 'codex'),
      AIPLANAUDIT_HOME: storeFolder, XDG_CONFIG_HOME: path.join(scoped, 'xdg') };
    const sevenDayFile = path.join(scoped, 'seven-day.html');
    await writeFile(sevenDayFile, sevenDayHtml);
    const sevenDay = spawnSync(process.execPath, ['scripts/html-checks.mjs', sevenDayFile],
      { encoding: 'utf8', env: environment });
    assert.equal(sevenDay.status, 0, `${sevenDay.stdout}\n${sevenDay.stderr}`);
    assert.doesNotMatch(sevenDay.stdout, /fail structural/);
    assert.match(sevenDay.stdout, /^check 15 pass structural$/m);
    assert.match(sevenDay.stdout, /^check 30 pass structural$/m);

    const pricedFile = path.join(scoped, 'four-week-priced.html');
    await writeFile(pricedFile, html);
    const priced = spawnSync(process.execPath, ['scripts/html-checks.mjs', pricedFile],
      { encoding: 'utf8', env: environment });
    assert.equal(priced.status, 0, `${priced.stdout}\n${priced.stderr}`);
    assert.doesNotMatch(priced.stdout, /fail/);
    assert.match(priced.stdout, /^check 15 pass structural$/m);
    assert.match(priced.stdout, /^check 30 pass structural$/m);
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('layout runner accepts rate panels with variable weekly point counts', async () => {
  const cases = [
    { name: 'three-week', weeks: 3, series: 1 },
    { name: 'one-week', weeks: 1, series: 1 },
    { name: 'seven-week', weeks: 7, series: 1 },
    { name: 'two-series', weeks: 3, series: 2 },
  ];
  for (const definition of cases) {
    const scoped = await mkdtemp(path.join(os.tmpdir(), `aiplanaudit-rate-count-${definition.name}-`));
    try {
      const store = await openStore({ storeOverride: scoped });
      try {
        for (let seriesIndex = 0; seriesIndex < definition.series; seriesIndex += 1) {
          const accountId = `synthetic-account-${seriesIndex}`;
          for (let weekIndex = 0; weekIndex < definition.weeks; weekIndex += 1) {
            const weekStart = new Date(Date.UTC(2026, 7, 3 + weekIndex * 7)).toISOString().slice(0, 10);
            for (const [hour, usedPercent] of [[10, 10], [12, 11]] as const) {
              store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
                accountId, windowLabel: '5h', windowMinutes: 300, usedPercent, resetsAt: '2027-01-01T00:00:00.000Z',
                observedAt: `${weekStart}T${hour}:00:00.000Z`, scope: 'all-models', source: 'rollout' }));
            }
            store.insertRecord({ id: `${definition.name}-${seriesIndex}-${weekIndex}`, vendor: 'codex',
              machineId: store.machineId, accountId, sessionId: `session-${seriesIndex}-${weekIndex}`,
              parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: 8 + weekIndex,
              outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
              reasoningTokens: 0, at: `${weekStart}T11:00:00.000Z`, localDay: weekStart,
              readerVersion: 'codex-synthetic', sourceFile: 'synthetic-source', sourceOffset: weekIndex + 1 });
          }
        }
        const reportFile = path.join(scoped, 'report.html');
        await writeFile(reportFile, buildHtmlReport(store, {}, new Date('2026-10-01T00:00:00.000Z')).html);
      } finally { await store.close(); }
      const reportFile = path.join(scoped, 'report.html');
      const result = spawnSync(process.execPath, ['scripts/html-checks.mjs', reportFile], { encoding: 'utf8' });
      assert.equal(result.status, 0, `${definition.name}\n${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /^check 18 pass structural$/m);
    } finally { await rm(scoped, { recursive: true, force: true }); }
  }
});

test('layout runner derives the reset break from the first weekly point', async () => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-first-week-reset-'));
  try {
    const storeFolder = path.join(scoped, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    try {
      const weeks = ['2026-08-03', '2026-08-10', '2026-08-17', '2026-08-24', '2026-08-31'];
      for (const [weekIndex, weekStart] of weeks.entries()) {
        const observations = weekIndex === 0
          ? [[9, 10, '2026-08-08T00:00:00.000Z'], [10, 5, '2026-08-15T00:00:00.000Z'],
            [12, 6, '2026-08-15T00:00:00.000Z']] as const
          : [[10, 10 + weekIndex * 2, '2026-08-15T00:00:00.000Z'],
            [12, 11 + weekIndex * 2, '2026-08-15T00:00:00.000Z']] as const;
        for (const [hour, usedPercent, resetsAt] of observations) {
          store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
            accountId: 'synthetic-account', windowLabel: '7d', windowMinutes: 10_080, usedPercent, resetsAt,
            observedAt: `${weekStart}T${String(hour).padStart(2, '0')}:00:00.000Z`, scope: 'all-models', source: 'rollout' }));
        }
        store.insertRecord({ id: `first-reset-${weekIndex}`, vendor: 'codex', machineId: store.machineId,
          accountId: 'synthetic-account', sessionId: `session-${weekIndex}`, parentSessionId: null, projectKey: null,
          model: 'gpt-5', tier: 'standard', inputTokens: 20 + weekIndex, outputTokens: 0, cacheReadTokens: 0,
          cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
          at: `${weekStart}T11:00:00.000Z`, localDay: weekStart, readerVersion: 'codex-synthetic',
          sourceFile: 'synthetic-source', sourceOffset: weekIndex + 1 });
      }
    } finally { await store.close(); }

    const cli = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
    const environment = { ...process.env, HOME: scoped, USERPROFILE: scoped, CLAUDE_CONFIG_DIR: path.join(scoped, 'claude'),
      CODEX_HOME: path.join(scoped, 'codex'), AIPLANAUDIT_HOME: storeFolder };
    const exported = spawnSync(process.execPath,
      [cli, 'export', '--format', 'html', '--no-scan', '--store', storeFolder], { encoding: 'utf8', env: environment });
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(exported.stdout, /class="reset-line" x1="40"/);
    assert.match(exported.stdout,
      /<polyline class="trend-line" points="40,[^ ]+ 130,[^ ]+ 220,[^ ]+ 310,[^ ]+ 400,/);

    const reportFile = path.join(scoped, 'report.html');
    await writeFile(reportFile, exported.stdout);
    const result = spawnSync(process.execPath, ['scripts/html-checks.mjs', reportFile], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout || result.stderr);
    assert.match(result.stdout, /^check 19 pass structural$/m);
  } finally { await rm(scoped, { recursive: true, force: true }); }
});

test('layout check 14: print page breaks and split guards are pinned', () => {
  assert.match(html, /#totals, #quota, #rates, #tree \{ break-before: page; \}/);
  assert.match(html, /thead \{ display: table-header-group; \}/);
  assert.match(html, /tr, \.tree-list > li \{ break-inside: avoid; \}/);
  assert.match(html, /\.rate-panel[^}]*break-inside: avoid/);
});

test('layout check 15: all visible money uses six decimals and nearby USD', () => {
  const money = [...html.matchAll(/class="money mono">([^<]+)</g)].map((match) => match[1]);
  assert.ok(money.length > 0);
  assert.ok(money.every((value) => /^\d+\.\d{6}$/.test(value ?? '')));
  assert.match(html, /API value in USD|API value \(USD\)|USD \/ %/);
  assert.match(html, /td\.num[^}]*text-align: right/);
});

test('layout check 16: daily bars preserve chronology exact text and common origin', () => {
  const daily = element('daily-series');
  assert.equal([...daily.matchAll(/class="bar-row"/g)].length, 5);
  for (const day of ['2026-09-28', '2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']) assert.match(daily, new RegExp(day));
  assert.match(daily, /class="bar-space"/);
  assert.match(html, /\.bar[^}]*background: var\(--sv-link\)/);
});

test('layout check 17: daily row tracks align and single-line labels stay in max-content tracks', () => {
  assert.match(html, /\.bar-row[^}]*grid-template-columns: max-content minmax\(0,1fr\) max-content/);
  assert.match(html, /\.bar-row[^}]*align-items: center/);
  assert.match(html, /\.bar-row \.row-key, \.bar-value[^}]*white-space: nowrap/);
  assert.match(element('daily-series'), /<span class="date-track mono"><span class="row-key">/);
});

test('layout check 18: rate charts carry five named points and a shared mapping', () => {
  const charts = [...html.matchAll(/<svg class="chart"([\s\S]*?)<\/svg>/g)].map((match) => match[1] ?? '');
  assert.ok(charts.length >= 1);
  for (const chart of charts) {
    assert.equal([...chart.matchAll(/class="rate-point"/g)].length, 5);
    assert.match(chart, /cx="40"/);
    assert.match(chart, /cx="400"/);
    assert.match(chart, /text-anchor="middle"/);
  }
  assert.match(html, /Exact weekly values/);
});

test('layout check 19: reset breaks and signed one-decimal trends are explicit', () => {
  assert.match(html, /class="reset-line"/);
  assert.match(html, />Reset<\/text>/);
  assert.match(html, /Four-week median/);
  assert.match(html, /[+-]\d+\.\d%|not enough data/);
  assert.doesNotMatch(html, /<polyline[^>]+points="[^"]*130,[^ ]+ 220,/);
});

test('layout check 20: chart alternatives and accessible SVG names remain readable', () => {
  assert.match(html, /<svg class="chart"[^>]+role="img" aria-labelledby="[^"]+"/);
  assert.match(html, /<title id="rate-title-/);
  assert.match(html, /<desc id="rate-desc-/);
  assert.match(html, /<figcaption>Weekly rate/);
  assert.match(element('daily-series'), /<figcaption id="daily-caption">/);
});

test('layout check 21: canonical contrast pairs remain above their thresholds', () => {
  const luminance = (hex: string): number => {
    const channels = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255)
      .map((value) => value <= .03928 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return .2126 * (channels[0] ?? 0) + .7152 * (channels[1] ?? 0) + .0722 * (channels[2] ?? 0);
  };
  const ratio = (left: string, right: string): number => {
    const values = [luminance(left), luminance(right)].sort((a, b) => b - a);
    return ((values[0] ?? 0) + .05) / ((values[1] ?? 0) + .05);
  };
  for (const [foreground, background, minimum] of [['#111927', '#FFFFFF', 4.5], ['#536176', '#EEF2F8', 4.5],
    ['#2447EB', '#FFFFFF', 3], ['#895000', '#FFF3DC', 4.5], ['#EDF2FA', '#101925', 4.5],
    ['#AAB7CA', '#182334', 4.5], ['#A3B5FF', '#101925', 3], ['#F1CA7A', '#322712', 4.5]] as const) {
    assert.ok(ratio(foreground, background) >= minimum, `${foreground} on ${background}`);
  }
});

test('layout check 22: quota observations retain reported values and gap status', () => {
  const quota = element('quota');
  assert.match(quota, /7d window/);
  assert.match(quota, /Used at observation/);
  assert.match(quota, /Observed at/);
  assert.match(quota, /Resets at/);
  assert.match(quota, /History has gaps/);
  assert.match(quota, /2026-11-01T18:00:00\.000Z/);
});

test('layout check 23: cache buckets and missing price claims stay separate', () => {
  const cache = element('cache');
  for (const label of ['Cache read', 'Cache write 5m', 'Cache write 1h', 'Idle gaps', 'Miss cost']) assert.match(cache, new RegExp(label));
  assert.doesNotMatch(cache, /unit price/i);
});

test('layout check 24: drift uses warning tokens and only measured causes', () => {
  const drift = /<aside class="drift caveat"([\s\S]*?)<\/aside>/.exec(html)?.[1] ?? '';
  assert.match(html, /\.caveat[^}]*var\(--sv-warning\)/);
  assert.doesNotMatch(drift, /brand|cobalt/i);
  assert.doesNotMatch(drift, /chat share caused/i);
  assert.match(drift, /modelMix|subagentShare|unexplained|not enough data/);
});

test('layout check 25: tree labels use vendor and week instead of session keys', () => {
  const tree = element('tree');
  assert.match(tree, /Claude|Codex/);
  assert.match(tree, /2026-W4[0-4]/);
  assert.match(tree, /Parent not in report/);
  assert.doesNotMatch(tree, /private-(?:child|root|missing)/);
  assert.match(tree, /Child session/);
});

test('layout check 26: reconcile categories are explicit no-data states', () => {
  const reconcile = element('reconcile');
  for (const label of ['Subagents', 'Rewritten transcripts', 'Price table', 'Forks and resumes', 'Unknown']) assert.match(reconcile, new RegExp(label));
  assert.equal([...reconcile.matchAll(/>No data</g)].length, 6);
  assert.doesNotMatch(reconcile, />0(?:\.0+)?</);
});

test('layout check 27: visible prose has no disallowed dashes or private fixture identifiers', () => {
  const visible = stripTags(html.replace(/<script[\s\S]*?<\/script>/, ''));
  assert.doesNotMatch(visible, /[\u2013\u2014]|&(?:ndash|mdash);/);
  assert.doesNotMatch(visible, /private-(?:child|root|missing)|synthetic-account|synthetic-source/);
  assert.match(html, /lang="en-GB"/);
});

test('layout check 28: each visible daily measurement traces to an embedded report row', () => {
  const report = reportJson();
  const daily = element('daily-series');
  for (const row of report.rows) {
    assert.match(daily, new RegExp(String(row.key)));
    const amount = ((row.apiEquivalent as { microUnits: number }).microUnits / 1_000_000).toFixed(6);
    assert.match(daily, new RegExp(amount));
  }
});

test('layout check 29: headings tables and scroll regions expose their structure', () => {
  assert.equal(occurrences(/<h1\b/g), 1);
  assert.ok(occurrences(/<h2\b/g) >= 8);
  assert.ok(occurrences(/<caption>/g) >= 6);
  assert.ok(occurrences(/scope="col"/g) >= 6);
  assert.ok(occurrences(/scope="row"/g) >= 6);
  assert.equal(occurrences(/class="table-scroll"[^>]+role="region"[^>]+tabindex="0"/g), 3);
});

test('layout check 30: overview and tree figures use canonical mono spans', () => {
  const overview = element('overview');
  const tree = element('tree');
  assert.match(overview, /class="money mono"/);
  assert.match(overview, /class="mono count"/);
  assert.match(tree, /class="mono money"/);
  assert.match(html, /font-variant-numeric: tabular-nums/);
});

test('HTML change from median says no rate for the selected week where a series has a median but no rise this week, and not enough data without a median', async () => {
  const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-html-rate-'));
  try {
    const storeFolder = path.join(root, 'store');
    const built = spawnSync(process.execPath, ['scripts/build-four-week-fixture.mjs', storeFolder], {
      encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'config'),
        CODEX_HOME: path.join(root, 'codex-empty'), AIPLANAUDIT_HOME: path.join(root, 'audit') },
    });
    assert.equal(built.status, 0, built.stderr);
    const store = await openStore({ storeOverride: storeFolder, readonly: true });
    try {
      const stats = (until: string): string[] => [...buildHtmlReport(store, { until }, new Date(`${until}T23:59:59.999Z`)).html
        .matchAll(/<h3>([^<]+)<\/h3><figure[\s\S]*?<dt>Four-week median<\/dt><dd>([^<]*)<\/dd><\/div><div><dt>Change from median<\/dt><dd>([^<]*)<\/dd>/g)]
        .map((match) => `${match[1]}: ${match[2]}, ${match[3]}`);
      assert.deepEqual(stats('2026-11-03'), ['Claude 5h: 15, no rate for the selected week', 'Codex 5h: 7.5, no rate for the selected week']);
      assert.deepEqual(stats('2026-12-01'), ['Claude 5h: No data, not enough data', 'Codex 5h: No data, not enough data']);
    } finally { await store.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
