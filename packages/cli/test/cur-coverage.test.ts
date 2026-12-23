import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { buildHtmlReport } from '../../engine/src/html/index.js';
import { makeReceipt } from '../../engine/src/receipts/index.js';
import { buildReport, coverageLine, type Coverage, type ReportDocument, type ReportOptions } from '../../engine/src/report.js';
import { openStore, type StoreRecord } from '../../engine/src/store/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { cursorCoverageSentences } from '../../engine/src/readers/cursor/coverage.js';
import { formatReceipt } from '../src/verbs/receipt.js';
import { formatReportCsv, formatReportTable } from '../src/verbs/report.js';
import { prepareCursorFixture } from './cursor-fixture.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixtureRoot = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', '3.30.14');
const usageFile = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', 'usage', 'usage.csv');
const options: ReportOptions = { by: 'day', tree: false };

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(env) });
}

const heldFrom = (coverage: Coverage): Record<string, string | null> =>
  coverage.heldFrom as unknown as Record<string, string | null>;

const coverageRecord = (vendor: 'claude' | 'codex' | 'cursor', machineId: string,
  at = '2026-11-14T12:00:00.000Z'): StoreRecord => ({
  id: `${vendor}:synthetic`, vendor, machineId, accountId: null, sessionId: `${vendor}-session`, parentSessionId: null,
  projectKey: null, model: `${vendor}-model`, tier: 'standard', inputTokens: 1, outputTokens: 1,
  cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
  at, localDay: at.slice(0, 10), readerVersion: `${vendor}-1`,
  sourceFile: 'synthetic-source', sourceOffset: 1,
});

test('three-vendor coverage names each vendor held-from date on text surfaces', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root, { copyFixture: false });
    const storeFolder = path.join(root, 'store');
    const env = { ...fixture.env, TZ: 'UTC' };
    const store = await openStore({ storeOverride: storeFolder });
    try {
      store.insertRecord(coverageRecord('claude', store.machineId, '2026-11-10T12:00:00.000Z'));
      store.insertRecord(coverageRecord('codex', store.machineId, '2026-11-12T12:00:00.000Z'));
      store.insertRecord(coverageRecord('cursor', store.machineId, '2026-11-14T12:00:00.000Z'));
      store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorCoverageSummary', ?)", [JSON.stringify({
        conversations: 1, earliestConversationDate: '2026-11-14', earliestLogDate: '2026-11-14', recordsSeenForJoin: 1,
      })]);
      const report = buildReport(store, { ...options, timeZone: 'UTC' });
      assert.deepEqual(heldFrom(report.coverage), {
        claude: '2026-11-10', codex: '2026-11-12', cursor: '2026-11-14',
      });
      const words = coverageLine(report.coverage);
      assert.match(words, /Claude held from 2026-11-10 on this machine/);
      assert.match(words, /Codex held from 2026-11-12 on this machine/);
      assert.match(words, /Cursor data held from 2026-11-14 on this machine/);
    } finally {
      await store.close();
    }

    const table = runCli(['report', '--no-scan', '--store', storeFolder], env);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /Claude held from 2026-11-10 on this machine/);
    assert.match(table.stdout, /Codex held from 2026-11-12 on this machine/);

    const csv = runCli(['report', '--csv', '--no-scan', '--store', storeFolder], env);
    assert.equal(csv.status, 0, csv.stderr);
    assert.match(csv.stderr, /Claude held from 2026-11-10 on this machine/);
    assert.match(csv.stderr, /Codex held from 2026-11-12 on this machine/);

    const html = runCli(['export', '--format', 'html', '--store', storeFolder], env);
    assert.equal(html.status, 0, html.stderr);
    assert.match(html.stdout, /Claude held from 2026-11-10 on this machine/);
    assert.match(html.stdout, /Codex held from 2026-11-12 on this machine/);
  });
});

test('vendor-filtered reports attach Cursor coverage only inside Cursor scope', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root, { copyFixture: false });
    const storeFolder = path.join(root, 'store');
    const env = { ...fixture.env, TZ: 'UTC' };
    const store = await openStore({ storeOverride: storeFolder });
    try {
      for (const vendor of ['claude', 'codex', 'cursor'] as const) {
        store.insertRecord(coverageRecord(vendor, store.machineId));
      }
      store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorCoverageSummary', ?)", [JSON.stringify({
        conversations: 1, earliestConversationDate: '2026-11-14', earliestLogDate: '2026-11-14', recordsSeenForJoin: 1,
      })]);
    } finally {
      await store.close();
    }

    const cursorSentence = /Cursor(?: data held from| token counts come from| local logs start at| billed figures|: sessions)|Unfiltered reports use Cursor log counts/;
    const claudeTable = runCli(['report', '--vendor', 'claude', '--no-scan', '--store', storeFolder], env);
    assert.equal(claudeTable.status, 0, claudeTable.stderr);
    assert.doesNotMatch(claudeTable.stdout, cursorSentence);

    const claudeJson = runCli(['report', '--vendor', 'claude', '--json', '--no-scan', '--store', storeFolder], env);
    assert.equal(claudeJson.status, 0, claudeJson.stderr);
    const claudeDocument = JSON.parse(claudeJson.stdout) as { coverage: { vendors: string[]; cursorCoverage?: unknown } };
    assert.deepEqual(claudeDocument.coverage.vendors, ['claude']);
    assert.equal(claudeDocument.coverage.cursorCoverage, undefined);

    const claudeCsv = runCli(['report', '--vendor', 'claude', '--csv', '--no-scan', '--store', storeFolder], env);
    assert.equal(claudeCsv.status, 0, claudeCsv.stderr);
    assert.doesNotMatch(claudeCsv.stderr, cursorSentence);

    const claudeHtml = runCli(['export', '--format', 'html', '--vendor', 'claude', '--store', storeFolder], env);
    assert.equal(claudeHtml.status, 0, claudeHtml.stderr);
    assert.doesNotMatch(claudeHtml.stdout, cursorSentence);

    const unfiltered = runCli(['report', '--no-scan', '--store', storeFolder], env);
    assert.equal(unfiltered.status, 0, unfiltered.stderr);
    assert.match(unfiltered.stdout, cursorSentence);

    const cursorOnly = runCli(['report', '--vendor', 'cursor', '--no-scan', '--store', storeFolder], env);
    assert.equal(cursorOnly.status, 0, cursorOnly.stderr);
    assert.match(cursorOnly.stdout, cursorSentence);
  });
});

test('Cursor cache writes carry a duration marker without changing JSON CSV or Claude tables', async () => {
  await withTempFolder(async (root) => {
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      store.insertRecord({
        ...coverageRecord('cursor', store.machineId), cacheWrite5mTokens: 17,
      });
      const report = buildReport(store, { ...options, timeZone: 'UTC' });
      const table = formatReportTable(report);
      assert.match(table, /17\*/,
        'Cursor cache writes in the Write 5m column need the duration marker');
      assert.match(table, /\* Cursor does not provide a duration for cache writes/);

      const rowKeys = ['apiEquivalent', 'cacheReadTokens', 'cacheWrite1hTokens', 'cacheWrite5mTokens', 'idleGaps',
        'inputTokens', 'key', 'missCost', 'outputTokens', 'priced', 'pricedPart', 'reasoningTokens', 'unpriced'];
      assert.deepEqual(Object.keys(report.rows[0] ?? {}).sort(), rowKeys);
      assert.deepEqual(Object.keys((JSON.parse(JSON.stringify(report)) as { rows: unknown[] }).rows[0] ?? {}).sort(), rowKeys);
      const csv = formatReportCsv(report);
      assert.equal(csv.split('\r\n')[0],
        'key,inputTokens,outputTokens,cacheReadTokens,cacheWrite5mTokens,cacheWrite1hTokens,reasoningTokens,idleGaps,cursorBilled,cursorFreeRows,missCostMicroUnits,apiEquivalentMicroUnits,priced,pricedPartMicroUnits,unpriced');
      assert.doesNotMatch(csv, /17\*/);

      const html = buildHtmlReport(store, { timeZone: 'UTC' }, new Date('2026-11-16T00:00:00.000Z')).html;
      assert.match(html, /Cache write 5m<\/th><td class="num mono">17\*/);
      assert.match(html, /\* Cursor does not provide a duration for cache writes/);
    } finally {
      await store.close();
    }
  });

  await withTempFolder(async (root) => {
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      store.insertRecord(coverageRecord('cursor', store.machineId));
      const report = buildReport(store, { ...options, timeZone: 'UTC' });
      assert.doesNotMatch(formatReportTable(report), /\* Cursor does not provide a duration for cache writes/,
        'a zero cache-write figure must not carry a marker note');
      const html = buildHtmlReport(store, { timeZone: 'UTC' }, new Date('2026-11-16T00:00:00.000Z')).html;
      assert.doesNotMatch(html, /\* Cursor does not provide a duration for cache writes/,
        'HTML with zero cache writes must not carry a marker note');
    } finally {
      await store.close();
    }
  });

  const claudeDocument: ReportDocument = {
    schema: 'aiplanaudit.report.v1', generatedAt: '2026-11-16T00:00:00.000Z',
    coverage: {
      vendors: ['claude'], machineIds: ['local'], localMachineId: 'local', heldFrom: '2026-11-14',
      unknownEventTypes: 0, priceSnapshotId: 'p-test', priceSnapshotDate: '2026-11-10', includesUnpriced: false,
    },
    rows: [{
      key: 'claude-row', inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWrite5mTokens: 4,
      cacheWrite1hTokens: 5, reasoningTokens: 0, idleGaps: 0,
      missCost: { currency: 'USD', microUnits: 6 }, priced: true,
      apiEquivalent: { currency: 'USD', microUnits: 7 },
    }],
  };
  assert.equal(formatReportTable(claudeDocument), [
    'Group       Input  Output  Cache read  Write 5m  Write 1h  Idle gaps  Cursor billed  Miss cost  API equivalent',
    'claude-row      1       2           3         4         5          0              -  $0.000006       $0.000007',
    'Claude held from 2026-11-14 on this machine; 0 unknown event types (see doctor); prices 2026-11-10 snapshot p-test',
    'receipt unavailable',
  ].join('\n'));
});

test('imported Cursor records use remote machine coverage while local records keep local coverage', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root);
    const sourceStore = path.join(root, 'source-store');
    const targetStore = path.join(root, 'target-store');
    const exportFile = path.join(root, 'cursor-export.json');
    const env = { ...fixture.env, TZ: 'UTC' };

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', sourceStore], env);
    assert.equal(scan.status, 0, scan.stderr);
    const localReport = runCli(['report', '--vendor', 'cursor', '--no-scan', '--store', sourceStore], env);
    assert.equal(localReport.status, 0, localReport.stderr);
    assert.match(localReport.stdout, /Cursor data held from 2026-10-25 on this machine/);

    const exported = runCli(['export', '--all', '--format', 'json', '--no-scan', '--store', sourceStore], env);
    assert.equal(exported.status, 0, exported.stderr);
    await writeFile(exportFile, exported.stdout);

    const target = await openStore({ storeOverride: targetStore });
    const targetMachineId = target.machineId;
    await target.close();
    const imported = runCli(['import', exportFile, '--store', targetStore], env);
    assert.equal(imported.status, 0, imported.stderr);
    const source = await openStore({ storeOverride: sourceStore, readonly: true });
    assert.notEqual(source.machineId, targetMachineId);
    await source.close();

    const remoteReport = runCli(['report', '--vendor', 'cursor', '--no-scan', '--store', targetStore], env);
    assert.equal(remoteReport.status, 0, remoteReport.stderr);
    assert.match(remoteReport.stdout, /Cursor data held from 2026-10-25 across 1 machine/);
    assert.doesNotMatch(remoteReport.stdout, /Cursor data held from 2026-10-25 on this machine/);
  });
});

test('Cursor fixture report carries coverage words through reports receipts HTML scan sources and help', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const fixture = await prepareCursorFixture(root);
    const totals = JSON.parse(await readFile(path.join(fixtureRoot, 'totals.json'), 'utf8')) as { earliestLogDate: string };
    const env = {
      ...fixture.env,
      TZ: 'Europe/London',
    };

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder], env);
    assert.equal(scan.status, 0, scan.stderr);
    const store = await openStore({ storeOverride: storeFolder });
    try {
      const report = buildReport(store, options);
      assert.equal(heldFrom(report.coverage).cursor, totals.earliestLogDate);
      const words = coverageLine(report.coverage);
      assert.match(words, /Cursor data held from 2026-10-25 on this machine/);
      assert.match(words, /Cursor token counts come from its local log and are not billed figures/);
      assert.match(scan.stdout, /Cursor token counts come from its local log and are not billed figures/);

      const receipt = makeReceipt(store, report, options);
      assert.ok(receipt.cursorCoverage?.includes('Cursor token counts come from its local log and are not billed figures'));
      assert.equal(formatReceipt(receipt).endsWith(`\n${receipt.cursorCoverage?.join('\n')}`), true,
        'Markdown report receipt should end with every Cursor coverage sentence in JSON order');
      const html = buildHtmlReport(store, {}, new Date('2026-11-16T00:00:00.000Z')).html;
      assert.equal((html.match(/Cursor token counts come from its local log and are not billed figures/g) ?? []).length, 2);
    } finally {
      await store.close();
    }

    const sources = runCli(['sources', '--store', storeFolder], env);
    assert.equal(sources.status, 0, sources.stderr);
    assert.match(sources.stdout, /Cursor token counts come from its local log and are not billed figures/);
    const help = runCli(['help', 'scan'], env);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Cursor token counts come from its local log and are not billed figures/);

    const imported = runCli(['cursor', 'import', usageFile, '--store', storeFolder], env);
    assert.equal(imported.status, 0, imported.stderr);
    const importedStore = await openStore({ storeOverride: storeFolder });
    try {
      const bounds = importedStore.cursorBilledUsageBounds();
      assert.ok(bounds);
      const words = coverageLine(buildReport(importedStore, options).coverage);
      assert.match(words, new RegExp(`Cursor billed figures from the usage file, ${bounds.first} to ${bounds.last}`));
      assert.match(words, /Unfiltered reports use Cursor log counts outside the imported span\. These are not billed figures/);
    } finally {
      await importedStore.close();
    }
  });
});

test('Cursor home without logs still scans store conversations and reports coverage', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const fixture = await prepareCursorFixture(root);
    await rm(path.join(fixture.cursorHome, 'logs'), { recursive: true });
    const env = {
      ...fixture.env,
      TZ: 'Europe/London',
    };

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(scan.status, 0, scan.stderr);
    const summary = (JSON.parse(scan.stdout) as { vendors: Array<{ conversations: number; filesSeen: number }> }).vendors[0];
    assert.equal(summary?.conversations, 4);
    assert.equal(summary.filesSeen, 0);

    const textScan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder], env);
    assert.equal(textScan.status, 0, textScan.stderr);
    assert.match(textScan.stdout, /Cursor: sessions and models only, no token counts/);

    const store = await openStore({ storeOverride: storeFolder });
    try {
      const report = buildReport(store, { ...options, timeZone: 'Europe/London' });
      assert.match(coverageLine(report.coverage), /Cursor: sessions and models only, no token counts/);
      assert.doesNotMatch(formatReportTable(report), /\* Cursor does not provide a duration for cache writes/,
        'a conversation-only report must not carry a marker note');
      const html = buildHtmlReport(store, { timeZone: 'Europe/London' }, new Date('2026-11-16T00:00:00.000Z')).html;
      assert.match(html, /id="coverage-top"[^>]*>[^<]*Cursor: sessions and models only, no token counts/);
      assert.match(html, /id="coverage-bottom"[^>]*>[^<]*Cursor: sessions and models only, no token counts/);
      assert.doesNotMatch(html, /\* Cursor does not provide a duration for cache writes/,
        'conversation-only HTML must not carry a marker note');
    } finally {
      await store.close();
    }
  });
});

test('Cursor coverage counts only machines that supplied Cursor data', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const fixture = await prepareCursorFixture(root);
    await rm(path.join(fixture.cursorHome, 'logs'), { recursive: true });
    const env = { ...fixture.env, TZ: 'Europe/London' };

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder], env);
    assert.equal(scan.status, 0, scan.stderr);

    const store = await openStore({ storeOverride: storeFolder });
    try {
      store.insertRecord(coverageRecord('claude', 'remote-machine', '2026-11-12T12:00:00.000Z'));
      const report = buildReport(store, { ...options, timeZone: 'Europe/London' });
      const cursorCoverage = report.coverage.cursorCoverage as { machineIds?: string[] } | undefined;
      assert.deepEqual(cursorCoverage?.machineIds, [store.machineId]);
      assert.match(coverageLine(report.coverage), /Cursor data held from 2026-11-10 on this machine/);
      assert.doesNotMatch(coverageLine(report.coverage), /Cursor data held from 2026-11-10 across/);

      const receipt = makeReceipt(store, report, { ...options, timeZone: 'Europe/London' });
      assert.ok(receipt.cursorCoverage?.includes('Cursor data held from 2026-11-10 on this machine'));
    } finally {
      await store.close();
    }

    const table = runCli(['report', '--no-scan', '--store', storeFolder, '--tz', 'Europe/London'], env);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /Cursor data held from 2026-11-10 on this machine/);

    const json = runCli(['report', '--json', '--no-scan', '--store', storeFolder, '--tz', 'Europe/London'], env);
    assert.equal(json.status, 0, json.stderr);
    const document = JSON.parse(json.stdout) as { coverage: { cursorCoverage: { machineIds: string[] } } };
    const local = await openStore({ storeOverride: storeFolder, readonly: true });
    try {
      assert.deepEqual(document.coverage.cursorCoverage.machineIds, [local.machineId]);
    } finally {
      await local.close();
    }
  });
});

test('Cursor usage import supplies token figures when the home has no logs', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const fixture = await prepareCursorFixture(root);
    await rm(path.join(fixture.cursorHome, 'logs'), { recursive: true });
    const env = {
      ...fixture.env,
      TZ: 'Europe/London',
    };

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder], env);
    assert.equal(scan.status, 0, scan.stderr);
    const imported = runCli(['cursor', 'import', usageFile, '--store', storeFolder], env);
    assert.equal(imported.status, 0, imported.stderr);
    const report = runCli(['report', '--vendor', 'cursor', '--no-scan', '--store', storeFolder], env);
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /Cursor billed figures from the usage file/);
    assert.doesNotMatch(report.stdout, /Cursor: sessions and models only, no token counts/,
      'imported token figures must suppress the no-token sentence');
  });
});

test('Cursor scan and sources judge log coverage by stored per-call records', async () => {
  await withTempFolder(async (root) => {
    const noUsageFixture = await prepareCursorFixture(path.join(root, 'no-usage'));
    const logFolder = path.join(noUsageFixture.cursorHome, 'logs', '20261110T091500');
    await Promise.all([
      path.join(logFolder, 'window1_wb0', 'exthost', 'anysphere.cursor-always-local', 'synthetic-a.log'),
      path.join(logFolder, 'window1_wb1', 'exthost', 'anysphere.cursor-always-local', 'synthetic-b.log'),
    ].map((file) => rm(file)));
    const noUsageStore = path.join(root, 'no-usage-store');
    const noUsageScan = runCli(['scan', '--vendor', 'cursor', '--store', noUsageStore], noUsageFixture.env);
    assert.equal(noUsageScan.status, 0, noUsageScan.stderr);
    assert.doesNotMatch(noUsageScan.stdout, /Cursor token counts come from its local log and are not billed figures/);
    assert.match(noUsageScan.stdout, /Cursor: sessions and models only, no token counts/);

    const noUsageSources = runCli(['sources', '--store', noUsageStore], noUsageFixture.env);
    assert.equal(noUsageSources.status, 0, noUsageSources.stderr);
    assert.doesNotMatch(noUsageSources.stdout, /Cursor token counts come from its local log and are not billed figures/);
    assert.match(noUsageSources.stdout, /Cursor: sessions and models only, no token counts/);

    const wholeFixture = await prepareCursorFixture(path.join(root, 'whole'));
    const wholeStore = path.join(root, 'whole-store');
    const first = runCli(['scan', '--vendor', 'cursor', '--store', wholeStore], wholeFixture.env);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Cursor token counts come from its local log and are not billed figures/);

    await rm(path.join(wholeFixture.cursorHome, 'logs'), { recursive: true });
    const second = runCli(['scan', '--vendor', 'cursor', '--store', wholeStore], wholeFixture.env);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /0 records added/);
    assert.match(second.stdout, /Cursor token counts come from its local log and are not billed figures/);
    assert.doesNotMatch(second.stdout, /Cursor: sessions and models only, no token counts/);

    const wholeSources = runCli(['sources', '--store', wholeStore], wholeFixture.env);
    assert.equal(wholeSources.status, 0, wholeSources.stderr);
    assert.match(wholeSources.stdout, /Cursor token counts come from its local log and are not billed figures/);
    assert.doesNotMatch(wholeSources.stdout, /Cursor: sessions and models only, no token counts/);
  });
});

test('Cursor coverage distinguishes deleted logs and conversation-only stores', async () => {
  await withTempFolder(async (root) => {
    const store = await openStore({ storeOverride: root });
    try {
      store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorCoverageSummary', ?)", [JSON.stringify({
        conversations: 2,
        earliestConversationDate: '2026-10-20',
        earliestLogDate: '2026-10-25',
      })]);
      let report = buildReport(store, options);
      assert.match(coverageLine(report.coverage), /Cursor local logs start at 2026-10-25\. Earlier conversations are held/);

      store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorCoverageSummary', ?)", [JSON.stringify({
        conversations: 2,
        earliestConversationDate: '2026-10-20',
        earliestLogDate: null,
      })]);
      report = buildReport(store, options);
      assert.equal(heldFrom(report.coverage).cursor, '2026-10-20');
      assert.match(coverageLine(report.coverage), /Cursor: sessions and models only, no token counts/);
      assert.doesNotMatch(coverageLine(report.coverage), /Cursor token counts come from its local log/);
      assert.equal(makeReceipt(store, report, options).heldFrom.cursor, '2026-10-20');
    } finally {
      await store.close();
    }
  });
});

test('cursor coverage names local log counts outside several imported spans', () => {
  const sentences = cursorCoverageSentences({ conversations: 0, earliestConversationDate: null, earliestLogDate: '2026-10-01',
    recordsSeenForJoin: 1, hasLogRecords: true,
    billedUsageSpans: [{ first: '2026-10-02T00:00:00.000Z', last: '2026-10-03T00:00:00.000Z' }, { first: '2026-10-05T00:00:00.000Z', last: '2026-10-06T00:00:00.000Z' }] } as never);
  assert.ok(sentences.includes('Unfiltered reports use Cursor log counts outside imported spans. These are not billed figures'), sentences.join('\n'));
});

test('cursor import receipt text names the event and usage file dates', () => {
  const text = formatReceipt({ kind: 'cursorImport', id: 'r-synthetic', input: { schema: 'cursor.usage.csv.v1', events: 2,
    atRange: { first: '2026-10-02T00:00:00.000Z', last: '2026-10-03T00:00:00.000Z' } },
  cursorSources: { billedUsage: { first: '2026-10-02T00:00:00.000Z', last: '2026-10-03T00:00:00.000Z' }, localLog: 'outside the span when neither --account nor --machine is used' } } as never);
  assert.equal(text, '# Receipt r-synthetic\n\nKind: cursorImport\nInput schema: cursor.usage.csv.v1\nEvents: 2\n'
    + 'Event dates: 2026-10-02T00:00:00.000Z to 2026-10-03T00:00:00.000Z\n'
    + 'Cursor usage file dates: 2026-10-02T00:00:00.000Z to 2026-10-03T00:00:00.000Z');
});

test('the default HTML report holds no machine id anywhere in the file; the full form, report --json and the machine count keep them', async () => {
  await withTempFolder(async (root) => {
    const fixture = await prepareCursorFixture(root);
    const sourceStore = path.join(root, 'source-store');
    const targetStore = path.join(root, 'target-store');
    const exportFile = path.join(root, 'cursor-export.json');
    const env = { ...fixture.env, TZ: 'UTC' };

    assert.equal(runCli(['scan', '--vendor', 'cursor', '--store', sourceStore], env).status, 0);
    const exported = runCli(['export', '--all', '--format', 'json', '--no-scan', '--store', sourceStore], env);
    assert.equal(exported.status, 0, exported.stderr);
    await writeFile(exportFile, exported.stdout);
    const imported = runCli(['import', exportFile, '--store', targetStore], env);
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(runCli(['scan', '--vendor', 'cursor', '--store', targetStore], env).status, 0);
    const source = await openStore({ storeOverride: sourceStore, readonly: true });
    const importedMachineId = source.machineId;
    await source.close();
    const target = await openStore({ storeOverride: targetStore, readonly: true });
    const localMachineId = target.machineId;
    await target.close();
    assert.notEqual(importedMachineId, localMachineId);

    const json = runCli(['report', '--json', '--no-scan', '--store', targetStore], env);
    assert.equal(json.status, 0, json.stderr);
    const document = JSON.parse(json.stdout) as { coverage: { machineIds: string[]; localMachineId: string; cursorCoverage: { machineIds: string[] } } };
    assert.equal(document.coverage.localMachineId, localMachineId, 'report --json keeps localMachineId');
    assert.ok(document.coverage.machineIds.includes(importedMachineId), 'report --json keeps machineIds');
    assert.deepEqual(document.coverage.cursorCoverage.machineIds, [importedMachineId, localMachineId].sort(), 'report --json keeps the Cursor coverage machineIds');
    const table = runCli(['report', '--no-scan', '--store', targetStore], env);
    assert.equal(table.status, 0, table.stderr);
    const machineCount = /Cursor data held from \S+ across 2 machines/.exec(table.stdout)?.[0];
    assert.ok(machineCount, `the coverage line counts both machines: ${table.stdout}`);

    const full = runCli(['export', '--format', 'html', '--full-session-ids', '--no-scan', '--store', targetStore], env);
    assert.equal(full.status, 0, full.stderr);
    assert.ok(full.stdout.includes(localMachineId), 'the --full-session-ids form keeps the local machine id');
    assert.ok(full.stdout.includes(importedMachineId), 'the --full-session-ids form keeps the imported machine id');

    const html = runCli(['export', '--format', 'html', '--no-scan', '--store', targetStore], env);
    assert.equal(html.status, 0, html.stderr);
    assert.ok(html.stdout.includes(machineCount), 'the default form keeps the coverage line\'s machine count');
    assert.equal(html.stdout.includes(localMachineId), false, 'the default HTML file holds the store\'s own machine id nowhere, embedded data included');
    assert.equal(html.stdout.includes(importedMachineId), false, 'the default HTML file holds the imported record\'s machine id nowhere, embedded data included');
  });
});
