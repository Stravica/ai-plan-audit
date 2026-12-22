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
import { spawnEnv } from '../../../cli/test/spawn-env.js';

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
    env: spawnEnv({ ...process.env, TZ: 'UTC', HOME: folder, USERPROFILE: folder, CLAUDE_CONFIG_DIR: path.join(folder, 'claude'),
      CODEX_HOME: path.join(folder, 'codex'), AIPLANAUDIT_HOME: storeFolder }),
  });
  html = result.stdout;
  stderr = result.stderr;
  status = result.status;
});

after(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });

test('layout check 01: sections follow the binding order without scripts', () => {
  assert.equal(status, 0, stderr);
  const positions = ['overview', 'activity', 'totals', 'cache', 'quota', 'rates', 'reconcile'].map((id) => html.indexOf(`id="${id}"`));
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

test('layout check 03: overview keeps two independent measures, API value and Quota percent', () => {
  const overview = element('overview');
  assert.equal(occurrences(/class="metric"/g), 2);
  assert.deepEqual([...overview.matchAll(/<dt>([^<]+)<\/dt>/g)].map((match) => match[1]), ['API value', 'Quota percent']);
  const metrics = [...overview.matchAll(/<div class="metric">([\s\S]*?)<\/div>/g)].map((match) => match[1] ?? '');
  assert.match(metrics[0] ?? '', /^<dt>API value<\/dt><dd><span class="currency mono">USD<\/span><span class="value">(?:<span class="money mono">[\d.]+<\/span>|<span class="muted">No data<\/span>)<\/span><\/dd>/);
  assert.match(metrics[1] ?? '', /^<dt>Quota percent<\/dt><dd class="state"><a href="#quota">See windows<\/a><\/dd>/);
  assert.doesNotMatch(metrics[1] ?? '', /class="money|USD/);
  assert.doesNotMatch(metrics[0] ?? '', /%|See windows/);
});

const exportFromFixture = (args: string[]): SpawnSyncReturns<string> => {
  const storeFolder = path.join(folder, 'store');
  return spawnSync(process.execPath, [path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js'), ...args, '--no-scan', '--store', storeFolder], {
    encoding: 'utf8',
    env: spawnEnv({ ...process.env, TZ: 'UTC', HOME: folder, USERPROFILE: folder, CLAUDE_CONFIG_DIR: path.join(folder, 'claude'),
      CODEX_HOME: path.join(folder, 'codex'), AIPLANAUDIT_HOME: storeFolder }),
  });
};

test('the HTML file holds no subscription measure in markup or embedded data, default and full session ids', () => {
  for (const args of [['export', '--format', 'html'], ['export', '--format', 'html', '--full-session-ids']]) {
    const result = exportFromFixture(args);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /subscription/i, args.join(' '));
    const embedded = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(result.stdout)?.[1];
    assert.ok(embedded, args.join(' '));
    JSON.parse(embedded);
    assert.doesNotMatch(embedded, /subscription/i, args.join(' '));
  }
});

test('the totals note under Totals by period holds its final words', () => {
  const result = exportFromFixture(['export', '--format', 'html']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("<p class=\"note\">These tables use the same filtered records as the rest of the report. Quota percent is not reported for these rows.</p>"), 'the totals note');
});

test('report --json and export --format json carry no subscription key at any depth', () => {
  const keysMatching = (value: unknown, pattern: RegExp, at = '$'): string[] => {
    if (Array.isArray(value)) return value.flatMap((item, index) => keysMatching(item, pattern, `${at}[${index}]`));
    if (value === null || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, item]) =>
      [...(pattern.test(key) ? [`${at}.${key}`] : []), ...keysMatching(item, pattern, `${at}.${key}`)]);
  };
  for (const args of [['report', '--json'], ['export', '--format', 'json']]) {
    const result = exportFromFixture(args);
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as unknown;
    assert.ok(parsed !== null && typeof parsed === 'object', args.join(' '));
    assert.deepEqual(keysMatching(parsed, /subscription/i), [], args.join(' '));
  }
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
    assert.match(result.html, />3\.33<\/td>/);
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
  assert.match(html, /\.table-scroll[^}]*max-width: 100%[^}]*overflow-x: auto/);
  assert.ok(occurrences(/<table\b/g) > 0);
  assert.deepEqual(tablesOutsideRegions(html), []);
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

test('full-id embedded session rows remain complete', async () => {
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
      { encoding: 'utf8', env: spawnEnv(environment) });
    const full = spawnSync(process.execPath, [cli, 'export', '--format', 'html', '--full-session-ids', '--store', storeFolder],
      { encoding: 'utf8', env: spawnEnv(environment) });
    assert.equal(safe.status, 0, safe.stderr);
    assert.equal(full.status, 0, full.stderr);
    assert.equal([...safe.stdout.matchAll(/sentinel-session-identifier/g)].length, 0);
    assert.equal([...full.stdout.matchAll(/sentinel-session-identifier/g)].length, 1);
    assert.equal([...safe.stdout.matchAll(new RegExp(sentinelMachineId, 'g'))].length, 0);
    assert.equal([...full.stdout.matchAll(new RegExp(sentinelMachineId, 'g'))].length, 2);
    const safeReport = JSON.parse(/id="report-data">([\s\S]*?)<\/script>/.exec(safe.stdout)?.[1] ?? '{}') as { rows: unknown[] };
    const fullReport = JSON.parse(/id="report-data">([\s\S]*?)<\/script>/.exec(full.stdout)?.[1] ?? '{}') as { rows: unknown[] };
    assert.deepEqual(safeReport.rows, fullReport.rows);
    assert.ok(safe.stdout.includes("This file contains daily, weekly and monthly usage totals and model summaries from this store. It also includes cache and idle-gap totals, quota windows, rate and drift, coverage and a receipt id. Quota windows include percentages and reset times. The embedded report data contains no machine ids. Session ids, prompts, paths and project names are not included."));
    assert.ok(full.stdout.includes("This file contains daily, weekly and monthly usage totals and model summaries from this store. It also includes cache and idle-gap totals, quota windows, rate and drift, coverage and a receipt id. Quota windows include percentages and reset times. Session ids and parent session ids appear only in embedded report data, which also includes machine ids. Prompts, paths and project names are not included."));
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
      [cli, 'export', '--format', 'html', '--no-scan', '--store', storeFolder], { encoding: 'utf8', env: spawnEnv(environment) });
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
  assert.match(html, /#totals, #quota, #rates \{ break-before: page; \}/);
  assert.match(html, /thead \{ display: table-header-group; \}/);
  assert.match(html, /tr \{ break-inside: avoid; \}/);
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
  const charts = chartsOf(html).filter((chart) => /class="reset-line"/.test(chart));
  assert.ok(charts.length >= 1);
  for (const chart of charts) assertResetLabelBox(chart);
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

test('layout check 25: the report has no Subagent tree section, link, rule or words', () => {
  assert.deepEqual(treeTraces(html), []);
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
  assert.ok(occurrences(/<h2\b/g) >= 7);
  assert.ok(occurrences(/<caption>/g) >= 6);
  assert.ok(occurrences(/scope="col"/g) >= 6);
  assert.ok(occurrences(/scope="row"/g) >= 6);
  assert.ok(occurrences(/class="table-scroll"[^>]+role="region"[^>]+tabindex="0"/g) >= 3);
  assert.deepEqual(tablesOutsideRegions(html), []);
});

test('layout check 30: overview figures use canonical mono spans', () => {
  const overview = element('overview');
  assert.match(overview, /class="money mono"/);
  assert.match(overview, /class="mono count"/);
  assert.match(html, /font-variant-numeric: tabular-nums/);
});

// RT1 and layout check 25: every trace of the Subagent tree a report could still carry, as a list (empty when absent).
// Visible text is the markup with every script element removed, then tags stripped; Subagents may appear in reconcile.
const treeTraces = (markup: string): string[] => {
  const visible = (source: string): string => stripTags(source.replace(/<script\b[\s\S]*?<\/script>/g, ''));
  const styles = [...markup.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1] ?? '').join('\n');
  const outsideReconcile = visible(markup.replace(/<section\b[^>]*\sid="reconcile"[\s\S]*?<\/section>/, ''));
  return [
    ...[/\sid="tree"/, /href="#tree"/, /class="tree-list"/, /tree-entry/].filter((pattern) => pattern.test(markup)).map(String),
    ...cssSelectorRules(styles).map((rule) => rule.selector).filter((selector) => /#tree(?![\w-])|\.tree-/.test(selector)).map((selector) => `css ${selector}`),
    ...['Subagent tree', 'Parent not in report', 'Child session', 'No parent reported', 'showing 200 of'].filter((words) => visible(markup).includes(words)),
    ...(outsideReconcile.includes('Subagents') ? ['Subagents outside reconcile'] : []),
  ];
};
// The four-week fixture store, built as the change-from-median test below builds it; the store is opened read-only.
const withFourWeekStore = async (use: (store: Store) => Promise<void> | void): Promise<void> => {
  const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-html-four-week-'));
  try {
    const storeFolder = path.join(root, 'store');
    const built = spawnSync(process.execPath, ['scripts/build-four-week-fixture.mjs', storeFolder], {
      encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'config'),
        CODEX_HOME: path.join(root, 'codex-empty'), AIPLANAUDIT_HOME: path.join(root, 'audit') },
    });
    assert.equal(built.status, 0, built.stderr);
    const store = await openStore({ storeOverride: storeFolder, readonly: true });
    try { await use(store); } finally { await store.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
};

test('RT1: the report has no Subagent tree section, link, rule or words, on the main fixture, the four-week fixture and its full-id form', async () => {
  assert.deepEqual(treeTraces(html), [], 'main fixture');
  await withFourWeekStore((store) => {
    const now = new Date('2026-12-01T23:59:59.999Z');
    assert.deepEqual(treeTraces(buildHtmlReport(store, {}, now).html), [], 'four-week fixture');
    assert.deepEqual(treeTraces(buildHtmlReport(store, {}, now, true).html), [], 'four-week fixture, full session ids');
  });
});

test('RT2: the section links and section headings read exactly the six sections in order', () => {
  const nav = /<nav class="contents[^"]*"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '';
  assert.deepEqual([...nav.matchAll(/<a href="#([^"]+)">([^<]*)<\/a>/g)].map((match) => `${match[1]} ${match[2]}`),
    ['activity Activity', 'totals Totals', 'cache Cache and gaps', 'quota Quota', 'rates Rate and drift', 'reconcile Reconcile']);
  assert.deepEqual([...html.matchAll(/<section\b[^>]*\sclass="section"[^>]*>[\s\S]*?<h2\b[^>]*>([^<]*)<\/h2>/g)].map((match) => match[1]),
    ['Recorded activity', 'Totals by period', 'Cache and idle gaps', 'Quota windows', 'Exchange rate and drift', 'Reconcile']);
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
        .matchAll(/<h3>([^<]+)<\/h3><figure[\s\S]*?<dt>Four-week median<\/dt><dd>([^<]*)<\/dd><\/div><div><dt>Change from median<\/dt><dd(?: class="[^"]*")?>([^<]*)<\/dd>/g)]
        .map((match) => `${match[1]}: ${match[2]}, ${match[3]}`);
      assert.deepEqual(stats('2026-11-03'), ['Claude 5h: 15, no rate for the selected week', 'Codex 5h: 7.5, no rate for the selected week']);
      assert.deepEqual(stats('2026-12-01'), ['Claude 5h: No data, not enough data', 'Codex 5h: No data, not enough data']);
    } finally { await store.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Report-check items HR1 to HR9, read from the generated markup at attribute level (no renderer).
// Text boxes use an estimated width of characters x 0.6 x the font size of the text's class, and a top at y minus
// that size: 15 user units for class tick-label, 20 for every other chart text (the week labels, class axis-label,
// and the Reset label, class reset-label; the body size of 18 px times 1.111111, one CSS pixel per user unit at the
// 440-unit design width).
const CHART_FONT_UNITS = 20;
const TICK_FONT_UNITS = 15;
const CHART_CHARACTER_FACTOR = 0.6;
const isTick = (tag: string): boolean => /\sclass="(?:[^"]*\s)?tick-label(?:\s[^"]*)?"/.test(tag);
const chartsOf = (markup: string): string[] => [...markup.matchAll(/<svg class="chart"([\s\S]*?)<\/svg>/g)].map((match) => match[1] ?? '');
const attribute = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
interface ChartText { tag: string; content: string; x: number; y: number; anchor: string; left: number; right: number; top: number; bottom: number }
const chartTexts = (chart: string): ChartText[] => [...chart.matchAll(/(<text\b[^>]*>)([^<]*)<\/text>/g)].map((match) => {
  const tag = match[1] ?? '';
  const content = stripTags(match[2] ?? '');
  const x = Number(attribute(tag, 'x'));
  const y = Number(attribute(tag, 'y'));
  const anchor = attribute(tag, 'text-anchor') ?? 'start';
  const size = isTick(tag) ? TICK_FONT_UNITS : CHART_FONT_UNITS;
  const width = content.length * CHART_CHARACTER_FACTOR * size;
  const left = anchor === 'middle' ? x - width / 2 : anchor === 'end' ? x - width : x;
  return { tag, content, x, y, anchor, left, right: left + width, top: y - size, bottom: y };
});
// A tick's compact number (ruling 5): no suffix below 1,000, k from 1,000, M from 1,000,000, at most four characters,
// a decimal k only under 10k and not whole. Read as its number with a tolerance of half a unit of its last shown digit.
const compactTick = (text: string): { value: number; tolerance: number } | undefined => {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?([kM]?)$/.exec(text);
  if (!match || text.length > 4) return undefined;
  const [, whole = '', fraction = '', suffix = ''] = match;
  const shown = Number(fraction ? `${whole}.${fraction}` : whole);
  if (suffix === '' && shown >= 1_000) return undefined;
  if (suffix === 'k' && (shown < 1 || shown >= 1_000 || (fraction !== '' && (shown >= 10 || Number(fraction) === 0)))) return undefined;
  if (suffix === 'M' && shown < 1) return undefined;
  const unit = suffix === 'M' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  return { value: shown * unit, tolerance: 0.5 * 10 ** -fraction.length * unit };
};
const boxesMeet = (one: ChartText, other: ChartText): boolean =>
  one.left < other.right && other.left < one.right && one.top < other.bottom && other.top < one.bottom;
// Ruling 6's Reset-label read (HR3, HR3b, HR3c, HR3d and the twin of layout check 19; check 19 in
// scripts/html-checks.mjs carries the same rule and numbers). The label's box is the 20-unit estimate run down to
// y plus 5 for the descent; it lies wholly on one side of its dashed line with its nearer edge at most 12 units from
// it, inside the plot (x 40 to 400, y 0 to 190), at least half the 3-unit stroke from every trend-line segment, at
// least each point's radius from every point, and meets no other chart text's box.
const RESET_LABEL_DESCENT = 5;
const RESET_LABEL_BESIDE = 12;
const TREND_HALF_STROKE = 1.5;
interface Box { left: number; right: number; top: number; bottom: number }
const pointToBox = (x: number, y: number, box: Box): number =>
  Math.hypot(Math.max(box.left - x, 0, x - box.right), Math.max(box.top - y, 0, y - box.bottom));
const pointToSegment = (x: number, y: number, ax: number, ay: number, bx: number, by: number): number => {
  const length = (bx - ax) ** 2 + (by - ay) ** 2;
  const along = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / length));
  return Math.hypot(x - (ax + along * (bx - ax)), y - (ay + along * (by - ay)));
};
const segmentsMeet = (a: number[], b: number[], c: number[], d: number[]): boolean => {
  const [ax = 0, ay = 0] = a; const [bx = 0, by = 0] = b; const [cx = 0, cy = 0] = c; const [dx = 0, dy = 0] = d;
  const turn = (px: number, py: number, qx: number, qy: number, rx: number, ry: number): number => Math.sign((qx - px) * (ry - py) - (qy - py) * (rx - px));
  const on = (px: number, py: number, qx: number, qy: number, rx: number, ry: number): boolean =>
    Math.min(px, qx) <= rx && rx <= Math.max(px, qx) && Math.min(py, qy) <= ry && ry <= Math.max(py, qy);
  const t1 = turn(ax, ay, bx, by, cx, cy); const t2 = turn(ax, ay, bx, by, dx, dy);
  const t3 = turn(cx, cy, dx, dy, ax, ay); const t4 = turn(cx, cy, dx, dy, bx, by);
  if (t1 !== t2 && t3 !== t4) return true;
  return (t1 === 0 && on(ax, ay, bx, by, cx, cy)) || (t2 === 0 && on(ax, ay, bx, by, dx, dy))
    || (t3 === 0 && on(cx, cy, dx, dy, ax, ay)) || (t4 === 0 && on(cx, cy, dx, dy, bx, by));
};
// Exact: 0 when the segment meets or enters the box, else the least of its ends to the box and the box corners to it.
const segmentToBox = (ax: number, ay: number, bx: number, by: number, box: Box): number => {
  const corners = [[box.left, box.top], [box.right, box.top], [box.right, box.bottom], [box.left, box.bottom]];
  if (pointToBox(ax, ay, box) === 0 || pointToBox(bx, by, box) === 0) return 0;
  if (corners.some((corner, index) => segmentsMeet([ax, ay], [bx, by], corner, corners[(index + 1) % 4] ?? corner))) return 0;
  return Math.min(pointToBox(ax, ay, box), pointToBox(bx, by, box),
    ...corners.map(([x = 0, y = 0]) => pointToSegment(x, y, ax, ay, bx, by)));
};
const assertResetLabelBox = (chart: string): void => {
  const line = /<line class="reset-line"[^>]*>/.exec(chart)?.[0] ?? '';
  const lineX = Number(attribute(line, 'x1'));
  const lineTop = Number(attribute(line, 'y1'));
  const lineBottom = Number(attribute(line, 'y2'));
  const texts = chartTexts(chart);
  const label = texts.find((text) => /class="reset-label"/.test(text.tag));
  assert.ok(label, 'the reset label');
  assert.equal(label.content, 'Reset');
  const box: ChartText = { ...label, bottom: label.y + RESET_LABEL_DESCENT };
  const spans = `box x ${box.left.toFixed(2)} to ${box.right.toFixed(2)}, y ${box.top.toFixed(2)} to ${box.bottom.toFixed(2)}`;
  const right = box.left >= lineX;
  assert.ok(right || box.right <= lineX, `reset label ${spans} crosses its line at x ${lineX} (y ${lineTop} to ${lineBottom})`);
  const gap = right ? box.left - lineX : lineX - box.right;
  assert.ok(gap <= RESET_LABEL_BESIDE, `reset label ${spans} is ${gap.toFixed(2)} from its line at x ${lineX}, over ${RESET_LABEL_BESIDE}`);
  assert.ok(box.left >= 40 && box.right <= 400 && box.top >= 0 && box.bottom <= 190, `reset label ${spans} is not inside the plot x 40 to 400, y 0 to 190`);
  for (const polyline of chart.matchAll(/<polyline\b[^>]*\sclass="trend-line"[^>]*>/g)) {
    const points = (attribute(polyline[0], 'points') ?? '').trim().split(/\s+/).map((pair) => pair.split(',').map(Number));
    for (let index = 1; index < points.length; index += 1) {
      const [ax = 0, ay = 0] = points[index - 1] ?? []; const [bx = 0, by = 0] = points[index] ?? [];
      const distance = segmentToBox(ax, ay, bx, by, box);
      assert.ok(distance >= TREND_HALF_STROKE, `reset label ${spans} is ${distance.toFixed(2)} from the trend segment ${ax},${ay} to ${bx},${by}, under ${TREND_HALF_STROKE}`);
    }
  }
  for (const circle of chart.matchAll(/<circle\b[^>]*\sclass="(?:rate-dot|missing-dot)"[^>]*>/g)) {
    const [cx, cy, r] = ['cx', 'cy', 'r'].map((name) => Number(attribute(circle[0], name)));
    const distance = pointToBox(cx ?? 0, cy ?? 0, box);
    assert.ok(distance >= (r ?? 0), `reset label ${spans} is ${distance.toFixed(2)} from the point ${cx},${cy}, under its radius ${r}`);
  }
  for (const other of texts.filter((text) => text !== label)) {
    assert.ok(!boxesMeet(box, other), `reset label ${spans} shares a box with "${other.content}"`);
  }
};
const chartScale = (markup: string): { reportMaximum: number; scale: number } => {
  const values = chartsOf(markup).flatMap((chart) =>
    [...chart.matchAll(/aria-label="[^"]+ ([\d.]+) tokens per quota percent"/g)].map((match) => Number(match[1])));
  const reportMaximum = Math.max(0, ...values);
  return { reportMaximum, scale: reportMaximum <= 24 ? 6 : 144 / reportMaximum };
};
// Every <table> must open directly inside a named, focusable .table-scroll region.
const tablesOutsideRegions = (markup: string): string[] => [...markup.matchAll(/<table\b[^>]*>/g)].filter((match) => {
  const before = markup.slice(0, match.index).trimEnd();
  const opening = before.slice(before.lastIndexOf('<'));
  return !(/^<div\b[^>]*>$/.test(opening) && /\sclass="(?:[^"]*\s)?table-scroll(?:\s[^"]*)?"/.test(opening)
    && /\srole="region"/.test(opening) && /\saria-label="[^"]+"/.test(opening) && /\stabindex="0"/.test(opening));
}).map((match) => markup.slice(match.index, match.index + 80));
const cssRules = (markup: string, selector: RegExp): string[] =>
  [...markup.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => selector.test(match[1] ?? '')).map((match) => match[2] ?? '');
// HR5: each CSS rule as its selector and body, and an @media block cut out by brace depth.
const cssSelectorRules = (css: string): Array<{ selector: string; body: string }> =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: (match[1] ?? '').trim(), body: (match[2] ?? '').trim() }));
const mediaBlock = (css: string, query: string): string => {
  const start = css.indexOf(query);
  if (start < 0) return '';
  let depth = 0;
  for (let index = css.indexOf('{', start); index < css.length; index += 1) {
    if (css[index] === '{') depth += 1;
    if (css[index] === '}') { depth -= 1; if (depth === 0) return css.slice(start, index + 1); }
  }
  return '';
};
const weeklyTables = (markup: string): string[] =>
  [...markup.matchAll(/<table\b[^>]*><caption>Exact weekly values<\/caption>([\s\S]*?)<\/table>/g)].map((match) => match[1] ?? '');

const rateFixtureHtml = async (build: (store: Store) => void): Promise<string> => {
  const scoped = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-hr-html-'));
  try {
    const store = await openStore({ storeOverride: scoped });
    try {
      build(store);
      return buildHtmlReport(store, {}, new Date('2026-11-15T00:00:00.000Z')).html;
    } finally { await store.close(); }
  } finally { await rm(scoped, { recursive: true, force: true }); }
};
// The six-unit y-mapping fixture: a rate of 3.3333333333333335 in its exact weekly values.
const sixUnitHtml = (): Promise<string> => rateFixtureHtml((store) => {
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
});
// A rate of 500,000 tokens per percent, wide enough to need grouping and to test the chart edges.
const highRateHtml = (): Promise<string> => rateFixtureHtml((store) => {
  for (const [hour, usedPercent] of [[10, 10], [12, 11]] as const) {
    store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', windowLabel: '5h', windowMinutes: 300, usedPercent,
      resetsAt: '2026-11-14T20:00:00.000Z', observedAt: `2026-11-14T${hour}:00:00.000Z`,
      scope: 'all-models', source: 'rollout' }));
  }
  store.insertRecord({ id: 'high-rate', vendor: 'codex', machineId: store.machineId,
    accountId: 'synthetic-account', sessionId: 'high-rate', parentSessionId: null, projectKey: null,
    model: 'gpt-5-codex-max-preview', tier: 'standard', inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0,
    cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
    at: '2026-11-14T11:00:00.000Z', localDay: '2026-11-14', readerVersion: 'codex-1',
    sourceFile: 'synthetic', sourceOffset: 1 });
});
// Five weekly points with the reset on the newest point (x 400): the 7d percent falls in the last week.
const newestResetHtml = (): Promise<string> => rateFixtureHtml((store) => {
  const weeks = ['2026-10-12', '2026-10-19', '2026-10-26', '2026-11-02', '2026-11-09'];
  for (const [weekIndex, weekStart] of weeks.entries()) {
    const observations = weekIndex === weeks.length - 1
      ? [[9, 19, '2026-11-10T00:00:00.000Z'], [10, 5, '2026-11-17T00:00:00.000Z'],
        [12, 6, '2026-11-17T00:00:00.000Z']] as const
      : [[10, 10 + weekIndex * 2, '2026-11-10T00:00:00.000Z'],
        [12, 11 + weekIndex * 2, '2026-11-10T00:00:00.000Z']] as const;
    for (const [hour, usedPercent, resetsAt] of observations) {
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
        accountId: 'synthetic-account', windowLabel: '7d', windowMinutes: 10_080, usedPercent, resetsAt,
        observedAt: `${weekStart}T${String(hour).padStart(2, '0')}:00:00.000Z`, scope: 'all-models', source: 'rollout' }));
    }
    store.insertRecord({ id: `newest-reset-${weekIndex}`, vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', sessionId: `session-${weekIndex}`, parentSessionId: null, projectKey: null,
      model: 'gpt-5', tier: 'standard', inputTokens: 20 + weekIndex, outputTokens: 0, cacheReadTokens: 0,
      cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
      at: `${weekStart}T11:00:00.000Z`, localDay: weekStart, readerVersion: 'codex-synthetic',
      sourceFile: 'synthetic-source', sourceOffset: weekIndex + 1 });
  }
});

// Five weekly points with the reset on the middle point (x 220), low over a report maximum of 100: the 7d percent falls
// in the third week, and the fourth week's rate is higher than the reset week's.
const lowResetHtml = (): Promise<string> => rateFixtureHtml((store) => {
  const weeks = ['2026-10-12', '2026-10-19', '2026-10-26', '2026-11-02', '2026-11-09'];
  const tokens = [100, 100, 80, 300, 100];
  for (const [weekIndex, weekStart] of weeks.entries()) {
    const observations = weekIndex === 2
      ? [[9, 19, '2026-11-01T00:00:00.000Z'], [10, 5, '2026-11-20T00:00:00.000Z'],
        [12, 6, '2026-11-20T00:00:00.000Z']] as const
      : [[10, 10 + weekIndex * 2, weekIndex < 2 ? '2026-11-01T00:00:00.000Z' : '2026-11-20T00:00:00.000Z'],
        [12, 11 + weekIndex * 2, weekIndex < 2 ? '2026-11-01T00:00:00.000Z' : '2026-11-20T00:00:00.000Z']] as const;
    for (const [hour, usedPercent, resetsAt] of observations) {
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
        accountId: 'synthetic-account', windowLabel: '7d', windowMinutes: 10_080, usedPercent, resetsAt,
        observedAt: `${weekStart}T${String(hour).padStart(2, '0')}:00:00.000Z`, scope: 'all-models', source: 'rollout' }));
    }
    store.insertRecord({ id: `low-reset-${weekIndex}`, vendor: 'codex', machineId: store.machineId,
      accountId: 'synthetic-account', sessionId: `session-${weekIndex}`, parentSessionId: null, projectKey: null,
      model: 'gpt-5', tier: 'standard', inputTokens: tokens[weekIndex] ?? 0, outputTokens: 0, cacheReadTokens: 0,
      cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
      at: `${weekStart}T11:00:00.000Z`, localDay: weekStart, readerVersion: 'codex-synthetic',
      sourceFile: 'synthetic-source', sourceOffset: weekIndex + 1 });
  }
});
// Five weekly points with the reset on the first point (x 40): the store shape of the first-week reset runner test.
const firstResetHtml = (): Promise<string> => rateFixtureHtml((store) => {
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
});

test('HR1: each rate chart point carries no value text, only its week label', async () => {
  for (const markup of [html, await sixUnitHtml(), await highRateHtml()]) {
    const groups = [...markup.matchAll(/<g class="rate-point"[^>]*>([\s\S]*?)<\/g>/g)].map((match) => match[1] ?? '');
    assert.ok(groups.length > 0);
    for (const group of groups) {
      const texts = [...group.matchAll(/<text\b[^>]*>[^<]*<\/text>/g)].map((match) => match[0]);
      assert.equal(texts.length, 1, `rate point holds ${texts.length} text elements: ${texts.join(' ')}`);
      assert.match(texts[0] ?? '', /class="axis-label"[^>]*y="222"[^>]*>W\d{2}<\/text>$/);
    }
  }
});

test('HR2: no chart text can lie outside the 440-unit viewBox and the chart rule is not overflow visible', async () => {
  for (const markup of [html, await sixUnitHtml(), await highRateHtml()]) {
    for (const chart of chartsOf(markup)) {
      for (const text of chartTexts(chart)) {
        assert.ok(text.left >= 0 && text.right <= 440, `chart text "${text.content}" spans ${text.left.toFixed(1)} to ${text.right.toFixed(1)}`);
      }
    }
  }
  const chartRules = cssRules(html, /\.rate-panel \.chart\s*$/);
  assert.ok(chartRules.length > 0);
  for (const rule of chartRules) assert.doesNotMatch(rule, /overflow:\s*visible/);
});

test('HR3: the Reset label\'s box sits beside its dashed line inside the plot and crosses no trend line, point or other text', () => {
  const charts = chartsOf(html).filter((chart) => /class="reset-line"/.test(chart));
  assert.ok(charts.length >= 1);
  for (const chart of charts) {
    const line = /<line class="reset-line"[^>]*>/.exec(chart)?.[0] ?? '';
    const lineX = Number(attribute(line, 'x1'));
    const point = new RegExp(`<circle[^>]+cx="${lineX}" cy="([\\d.]+)"`).exec(chart);
    assert.ok(point, 'the reset point');
    assertResetLabelBox(chart);
  }
});

test('HR3b: a Reset label\'s box on the newest point sits beside its dashed line inside the plot and crosses no trend line, point or other text', async () => {
  const charts = chartsOf(await newestResetHtml()).filter((chart) => /class="reset-line"/.test(chart));
  assert.equal(charts.length, 1);
  for (const chart of charts) {
    const line = /<line class="reset-line"[^>]*>/.exec(chart)?.[0] ?? '';
    const lineX = Number(attribute(line, 'x1'));
    const pointXs = [...chart.matchAll(/<circle[^>]+cx="([\d.]+)"/g)].map((match) => Number(match[1]));
    assert.equal(lineX, Math.max(...pointXs), 'the reset line is on the newest point');
    const point = new RegExp(`<circle[^>]+cx="${lineX}" cy="([\\d.]+)"`).exec(chart);
    assert.ok(point, 'the reset point');
    assertResetLabelBox(chart);
  }
});

test('HR3c: a Reset label\'s box on a low middle reset point sits beside its dashed line inside the plot and crosses no trend line, point or other text', async () => {
  const markup = await lowResetHtml();
  const charts = chartsOf(markup).filter((chart) => /class="reset-line"/.test(chart));
  assert.equal(charts.length, 1);
  const { reportMaximum } = chartScale(markup);
  assert.ok(reportMaximum > 24, `report maximum ${reportMaximum} is not above 24`);
  for (const chart of charts) {
    const lineX = Number(attribute(/<line class="reset-line"[^>]*>/.exec(chart)?.[0] ?? '', 'x1'));
    const points = [...chart.matchAll(/<circle[^>]+cx="([\d.]+)" cy="([\d.]+)"/g)].map((match) => ({ x: Number(match[1]), y: Number(match[2]) }));
    const resetIndex = points.findIndex((point) => point.x === lineX);
    assert.ok(resetIndex > 0 && resetIndex < points.length - 1, `the reset point ${resetIndex} is not a middle point of ${points.length}`);
    const resetY = points[resetIndex]?.y ?? 0;
    const nextY = points[resetIndex + 1]?.y ?? 0;
    assert.ok(190 - resetY <= 20, `the reset point cy ${resetY} is not within 20 units of the baseline`);
    assert.ok(nextY < resetY, `the next point cy ${nextY} is not higher than the reset point cy ${resetY}`);
    assertResetLabelBox(chart);
  }
});

test('HR3d: a Reset label\'s box on the first point sits beside its dashed line inside the plot and crosses no trend line, point or other text', async () => {
  const markup = await firstResetHtml();
  const charts = chartsOf(markup).filter((chart) => /class="reset-line"/.test(chart));
  assert.equal(charts.length, 1);
  for (const chart of charts) {
    assert.match(chart, /<line class="reset-line" x1="40"/);
    assertResetLabelBox(chart);
  }
});

test('HR4: each chart carries zero, half and report-maximum y ticks on the one shared scale', async () => {
  for (const markup of [html, await sixUnitHtml(), await highRateHtml()]) {
    const { reportMaximum, scale } = chartScale(markup);
    assert.ok(reportMaximum > 0);
    for (const chart of chartsOf(markup)) {
      const ticks = chartTexts(chart).filter((text) => isTick(text.tag));
      for (const tick of ticks) assert.ok(tick.anchor === 'end' && tick.x <= 36, `tick "${tick.content}" is ${tick.anchor}-anchored at x ${tick.x}`);
      // Ruling 5: the half tick is left out when it would sit closer than 15 units to its neighbour.
      const expected = scale * reportMaximum / 2 < 15 ? [0, reportMaximum] : [0, reportMaximum / 2, reportMaximum];
      assert.equal(ticks.length, expected.length, `ticks: ${ticks.map((tick) => tick.content).join(', ')}`);
      for (const value of expected) {
        const tick = ticks.find((item) => item.y.toFixed(2) === (190 - scale * value).toFixed(2));
        assert.ok(tick, `no tick at y ${(190 - scale * value).toFixed(2)} for ${value}`);
        const shown = compactTick(tick.content);
        assert.ok(shown, `tick "${tick.content}" is not a compact number`);
        assert.ok(Math.abs(shown.value - value) <= shown.tolerance + 1e-9, `tick "${tick.content}" for ${value}`);
      }
    }
    assert.match(markup, /<th scope="col" class="num">Tokens \/ %<\/th>/);
  }
});

test('RT3: the chart tick labels are one type step larger, body size times .833333', () => {
  const rules = cssRules(html, /(?:^|\s)\.chart \.tick-label\s*$/);
  assert.ok(rules.length > 0, 'no .chart .tick-label rule');
  assert.ok(rules.some((rule) => /font-size: calc\(var\(--sv-body-size\) \* \.833333\)/.test(rule)), rules.join(' | '));
});

// RT4: the word states of Change from median carry the class rate-note, whose rule sets the body type.
const RATE_NOTE = /\sclass="(?:[^"]*\s)?rate-note(?:\s[^"]*)?"/;
const changeFromMedian = (markup: string): Array<{ attributes: string; text: string }> =>
  [...markup.matchAll(/<dt>Change from median<\/dt><dd\b([^>]*)>([^<]*)<\/dd>/g)].map((match) => ({ attributes: match[1] ?? '', text: match[2] ?? '' }));

test('RT4: the change from median word states carry rate-note in body type and a numeric trend does not', async () => {
  await withFourWeekStore((store) => {
    for (const [until, words] of [['2026-11-03', 'no rate for the selected week'], ['2026-12-01', 'not enough data']] as const) {
      const states = changeFromMedian(buildHtmlReport(store, { until }, new Date(`${until}T23:59:59.999Z`)).html).filter((item) => item.text === words);
      assert.ok(states.length > 0, `no "${words}" at ${until}`);
      for (const state of states) assert.match(` ${state.attributes}`, RATE_NOTE, `"${words}" at ${until}: <dd${state.attributes}>`);
    }
  });
  await withFourWeekStore((store) => {
    const until = '2026-10-27';
    const numeric = changeFromMedian(buildHtmlReport(store, { until }, new Date(`${until}T23:59:59.999Z`)).html).filter((item) => /^[+-]\d+\.\d%$/.test(item.text));
    assert.ok(numeric.length > 0, `no numeric trend on the four-week fixture at ${until}`);
    for (const trend of numeric) assert.doesNotMatch(` ${trend.attributes}`, RATE_NOTE, `numeric trend ${trend.text}`);
  });
  const rules = cssRules(html, /(?:^|\s)\.rate-stats dd\.rate-note\s*$/);
  assert.ok(rules.some((rule) => /font-family: var\(--sv-font\)/.test(rule) && /font-size: var\(--sv-body-size\)/.test(rule)),
    `.rate-stats dd.rate-note rules: ${rules.join(' | ') || 'none'}`);
});

test('HR5: the By model table sits in a named focusable scroll region and no fixed table layout applies to it at any width', () => {
  assert.deepEqual(tablesOutsideRegions(element('model-summary')), []);
  assert.match(element('model-summary'), /<table\b[^>]*class="[^"]*model-table/);
  // Ruling 6: every .model-table rule, top level and in every @media block, and every bare table rule outside print.
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1] ?? '').join('\n');
  const print = mediaBlock(styles, '@media print');
  assert.ok(print.length > 0);
  const fixed = [
    ...cssSelectorRules(styles).filter((rule) => /\.model-table(?![\w-])/.test(rule.selector)),
    ...cssSelectorRules(styles.replace(print, '')).filter((rule) => rule.selector.split(',').some((part) => part.trim() === 'table')),
  ].filter((rule) => /table-layout:\s*fixed/.test(rule.body));
  assert.deepEqual(fixed.map((rule) => `${rule.selector} { ${rule.body} }`), [], 'a fixed table layout applies to the By model table');
});

test('HR6: each Exact weekly values table scrolls in its region and week keys do not wrap', async () => {
  for (const markup of [html, await sixUnitHtml()]) {
    const weekly = [...markup.matchAll(/<table\b[^>]*><caption>Exact weekly values<\/caption>/g)];
    assert.ok(weekly.length >= 1);
    const outside = tablesOutsideRegions(markup).filter((table) => /Exact weekly values/.test(table));
    assert.deepEqual(outside, []);
  }
  const keyRules = cssRules(html, /(?:th\.row-key|th \.row-key|table \.row-key|td \.row-key)/);
  assert.ok(keyRules.some((rule) => /white-space:\s*nowrap/.test(rule)), 'no nowrap rule for week keys in tables');
});

test('HR7: each Tokens / % cell is grouped with at most two decimals and the point keeps its raw value', async () => {
  for (const markup of [html, await sixUnitHtml(), await highRateHtml()]) {
    const cells = weeklyTables(markup).flatMap((table) =>
      [...table.matchAll(/<tr><th scope="row"[^>]*>[^<]*<\/th><td class="num mono">([^<]*)<\/td>/g)].map((match) => match[1] ?? ''));
    assert.ok(cells.length > 0);
    for (const cell of cells) assert.match(cell, /^(?:\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|No data)$/);
  }
  const high = await highRateHtml();
  assert.match(high, /<td class="num mono">500,000<\/td>/);
  assert.match(high, /aria-label="\d{4}-W\d{2} 500000 tokens per quota percent"/);
  assert.match(await sixUnitHtml(), /aria-label="\d{4}-W\d{2} 3\.3333333333333335 tokens per quota percent"/);
});

test('HR8: model-name row headers do not wrap and every table holding one scrolls in its region', async () => {
  for (const markup of [html, await highRateHtml()]) {
    assert.match(markup, /class="group-name"/);
    const groupRules = cssRules(markup, /\.group-name\s*$/);
    assert.ok(groupRules.some((rule) => /white-space:\s*nowrap/.test(rule)), 'no nowrap rule for .group-name');
    for (const rule of groupRules) assert.doesNotMatch(rule, /overflow-wrap:\s*anywhere/);
    const tables = [...markup.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/g)].map((match) => match[0]).filter((table) => /class="group-name"/.test(table));
    assert.ok(tables.length >= 1);
    const outside = tablesOutsideRegions(markup);
    for (const table of tables) assert.ok(!outside.includes(table.slice(0, 80)), `table outside a region: ${table.slice(0, 80)}`);
  }
});

test('HR9: no drift line repeats its trend text as its cause', () => {
  const lines = [...html.matchAll(/<p class="drift-line[^"]*">([^<]*)<\/p>/g)].map((match) => match[1] ?? '');
  assert.ok(lines.length >= 1);
  for (const line of lines) assert.doesNotMatch(line, /: (.+) \(\1\)$/);
  assert.ok(lines.includes('Status codex 7d: not enough data'), lines.join(' | '));
});
