import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import * as doctorModule from '../src/verbs/doctor.js';
import { makeReceipt } from '../../engine/src/receipts/index.js';
import { buildReport, readReportData } from '../../engine/src/report.js';
import { countCaptureFailure } from '../../engine/src/statusline/index.js';
import { priceSnapshot } from '../../engine/src/prices/index.js';
import { acquireStoreLock, openStore } from '../../engine/src/store/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

function run(args: string[], root: string, environment: NodeJS.ProcessEnv = {}) {
  const store = path.join(root, 'store');
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude,
      CODEX_HOME: codex, AIPLANAUDIT_HOME: store, ...environment }),
  });
}

async function seedWarningStore(root: string): Promise<void> {
  const folder = path.join(root, 'store');
  await Promise.all([mkdir(path.join(root, 'claude')), mkdir(path.join(root, 'codex'))]);
  const store = await openStore({ storeOverride: folder });
  store.insertRawEvent({ vendor: 'claude', sourceFile: 'synthetic-source', sourceOffset: 1,
    sniffedVersion: 'synthetic-future', readerVersion: 'claude-2', eventKind: 'synthetic_future_event',
    becameRecord: false, envelope: JSON.stringify({ kind: 'synthetic_future_event', parseError: true }) });
  await store.close();
  await countCaptureFailure(folder, 'nativeDriverUnavailable');
}

test('doctor text and JSON include every diagnostic line', async () => {
  await withTempFolder(async (root) => {
    await seedWarningStore(root);
    // UC5: the opt-out is set for this child, so doctor reports the off detail that names the variable (U-17).
    const json = run(['doctor', '--json'], root, { AIPLANAUDIT_UPDATE_CHECK: 'off' });
    assert.equal(json.status, 0, json.stderr);
    assert.equal(json.stderr, '');
    const document = JSON.parse(json.stdout) as Record<string, unknown> & {
      store: { integrityCheck: string; sizeBytes: number };
      priceSnapshot: { id: string; retrievedAt: string; ageDays: number };
      feed: { status: string; detail: string };
      findings: Array<{ kind: string; severity: string }>;
    };
    assert.equal(document.schema, 'aiplanaudit.doctor.v1');
    assert.equal(document.store.integrityCheck, 'ok');
    assert.ok(document.store.sizeBytes > 0);
    assert.equal(document.priceSnapshot.id, priceSnapshot.snapshotId);
    // The date is the snapshot's own and a real day, never one fixed here.
    assert.equal(document.priceSnapshot.retrievedAt, priceSnapshot.retrievedAt);
    assert.equal(new Date(`${document.priceSnapshot.retrievedAt}T00:00:00.000Z`).toISOString().slice(0, 10), document.priceSnapshot.retrievedAt);
    assert.ok(Number.isInteger(document.priceSnapshot.ageDays));
    assert.deepEqual(document.feed, { status: 'disabled', feed: null,
      detail: 'AIPLANAUDIT_UPDATE_CHECK has turned update checks off.', exitCode: 0 });
    assert.ok(document.findings.some((finding) => finding.kind === 'unknownEvents' && finding.severity === 'warn'));
    assert.ok(document.findings.some((finding) => finding.kind === 'unparsedLines' && finding.severity === 'warn'));
    assert.ok(document.findings.some((finding) => finding.kind === 'captureFailure' && finding.severity === 'warn'));

    const text = run(['doctor'], root);
    assert.equal(text.status, 0, text.stderr);
    for (const line of ['Platform:', 'Node:', 'Store:', 'Driver:', 'WAL:', 'Integrity:', 'Store size:', 'Lock:',
      'Statusline:', 'Capture failures:', 'Quota observations:', 'Price snapshot:', 'Feed:',
      'claude:', 'codex:', 'cursor:', 'Findings:']) {
      assert.match(text.stdout, new RegExp(`^${line}`, 'm'), line);
    }
    assert.match(text.stdout, /nativeDriverUnavailable=1/);
    assert.match(text.stdout, /; latest quota observation from any source /);
  });
});

test('SC1: doctor --json names the p-0004 price snapshot', async () => {
  await withTempFolder(async (root) => {
    const result = run(['doctor', '--json'], root);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as { priceSnapshot: { id: string } }).priceSnapshot.id, 'p-0004');
  });
});

test('doctor text uses the singular for a count of one and the plural above one', () => {
  const formatDoctor = doctorModule.formatDoctor;
  const result = (count: number) => ({
    schema: 'aiplanaudit.doctor.v1', platform: 'linux', isWsl: false, nodeVersion: 'v22.0.0', generatedAt: '2026-11-26T00:00:00.000Z',
    store: { path: 'store.db', exists: true, schemaVersion: 1, driver: 'better-sqlite3', driverReason: 'prebuilt driver loaded',
      wal: true, integrityCheck: 'ok', sizeBytes: count },
    lock: { kind: 'none' },
    statusline: { installed: false, state: null, operation: null, chainedCommand: false, captureFailures: {}, lastObservationAt: null },
    quotaObservations: [],
    vendors: [{ vendor: 'cursor', readerVersion: 'cursor-1', versions: [], unknownEvents: 0, unparsedLines: 0, busyLogs: count,
      conversationsWithoutTokens: count, joinedRecords: 0, recordsSeenForJoin: 0, joinRate: 0, equalityMatches: count,
      failedCopies: count, ambiguousTimes: count, unknownExtraHeaders: count, nonBlankOptionalCells: count, tokenMismatches: count,
      paths: Array.from({ length: count }, (_, index) => ({ path: `cursor-${index}`, status: 'found', verification: 'specified' })) }],
    priceSnapshot: { id: 'p-0002', retrievedAt: '2026-11-14', ageDays: count },
    feed: { status: 'disabled', feed: null, detail: 'AIPLANAUDIT_UPDATE_CHECK has turned update checks off.', exitCode: 0 },
    findings: [],
  }) as unknown as Parameters<typeof formatDoctor>[0];
  const one = formatDoctor(result(1));
  assert.match(one, /^Store size: 1 byte$/m);
  assert.match(one, /; age 1 day$/m);
  assert.match(one, /^cursor: reader cursor-1; 1 path found; versions unknown; 0 unknown; 0 unparsed; 1 busy logs_2\.sqlite; join rate 0\/0; 1 equality match; 1 conversation with no tokens; 1 failed copy; 1 ambiguous time; 1 unknown usage header; 1 non-blank optional usage cell; 1 token mismatch$/m);
  const two = formatDoctor(result(2));
  assert.match(two, /^Store size: 2 bytes$/m);
  assert.match(two, /; age 2 days$/m);
  assert.match(two, /^cursor: reader cursor-1; 2 paths found; versions unknown; 0 unknown; 0 unparsed; 2 busy logs_2\.sqlite; join rate 0\/0; 2 equality matches; 2 conversations with no tokens; 2 failed copies; 2 ambiguous times; 2 unknown usage headers; 2 non-blank optional usage cells; 2 token mismatches$/m);
});

test('doctor uses info warn error findings and classifies every health fact', () => {
  const exported = doctorModule as unknown as Record<string, unknown>;
  assert.equal(typeof exported.doctorFindings, 'function');
  const doctorFindings = exported.doctorFindings as (facts: unknown) => Array<{ kind: string; severity: string }>;
  const findings = doctorFindings({
    store: { exists: true, integrityCheck: 'failed', driver: 'sql.js', driverReason: 'forced by AIPLANAUDIT_FORCE_WASM=1' },
    lock: { kind: 'unreadable', ageMs: 1, stale: false },
    statusline: { captureFailures: { nativeDriverUnavailable: 2 }, captureCountersValid: true },
    vendors: [{ vendor: 'claude', unknownEvents: 2, unparsedLines: 1, busyLogs: 0 },
      { vendor: 'codex', unknownEvents: 0, unparsedLines: 0, busyLogs: 3 }],
    priceSnapshot: { ageDays: 31 },
  });
  assert.deepEqual(new Map(findings.map((finding) => [finding.kind, finding.severity])), new Map([
    ['storeIntegrity', 'error'], ['wasmDriver', 'info'], ['storeLock', 'error'], ['captureFailure', 'warn'],
    ['unknownEvents', 'warn'], ['unparsedLines', 'warn'], ['busyVendorFile', 'warn'], ['stalePriceSnapshot', 'info'],
  ]));
  const doctorMeetsFailOn = exported.doctorMeetsFailOn as
    (items: Array<{ severity: 'info' | 'warn' | 'error' }>, threshold?: 'info' | 'warn' | 'error') => boolean;
  assert.equal(doctorMeetsFailOn([{ severity: 'info' }], 'info'), true);
  assert.equal(doctorMeetsFailOn([{ severity: 'info' }], 'warn'), false);
  assert.equal(doctorMeetsFailOn([{ severity: 'warn' }], 'info'), true);
  assert.equal(doctorMeetsFailOn([{ severity: 'warn' }], 'warn'), true);
  assert.equal(doctorMeetsFailOn([{ severity: 'warn' }], 'error'), false);
  assert.equal(doctorMeetsFailOn([{ severity: 'error' }], 'error'), true);
  assert.equal(doctorMeetsFailOn([{ severity: 'error' }], undefined), false);
});

test('doctor fail thresholds share reconciliation severity ordering', async () => {
  await withTempFolder(async (root) => {
    await seedWarningStore(root);
    const normal = run(['doctor', '--json'], root);
    assert.equal(normal.status, 0, normal.stderr);
    assert.equal(run(['doctor', '--fail-on', 'error', '--json'], root).status, 0);
    const warn = run(['doctor', '--fail-on', 'warn', '--json'], root);
    assert.equal(warn.status, 2, warn.stderr);
    assert.equal(JSON.parse(warn.stdout).schema, 'aiplanaudit.doctor.v1');
    assert.equal(run(['doctor', '--fail-on', 'info'], root).status, 2);
    const bad = run(['doctor', '--fail-on', 'loud'], root);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /bad value for --fail-on/);
  });
});

test('doctor reports live locks and the WASM driver as info findings', async () => {
  await withTempFolder(async (root) => {
    await Promise.all([mkdir(path.join(root, 'claude')), mkdir(path.join(root, 'codex'))]);
    const folder = path.join(root, 'store');
    const store = await openStore({ storeOverride: folder, forceWasm: true });
    await store.close();
    const release = await acquireStoreLock(folder);
    try {
      const result = run(['doctor', '--json'], root, { AIPLANAUDIT_FORCE_WASM: '1' });
      assert.equal(result.status, 0, result.stderr);
      const document = JSON.parse(result.stdout) as { findings: Array<{ kind: string; severity: string }> };
      assert.ok(document.findings.some((finding) => finding.kind === 'wasmDriver' && finding.severity === 'info'));
      assert.ok(document.findings.some((finding) => finding.kind === 'storeLock' && finding.severity === 'info'));
    } finally {
      await release();
    }
  });
});

test('unknown events appear in doctor and report receipts', async () => {
  await withTempFolder(async (root) => {
    await seedWarningStore(root);
    const folder = path.join(root, 'store');
    const store = await openStore({ storeOverride: folder, readonly: true });
    try {
      const data = readReportData(store, { by: 'day', tree: false });
      const report = buildReport(store, { by: 'day', tree: false }, data);
      const receipt = makeReceipt(store, report, { by: 'day', tree: false }, data);
      assert.equal(receipt.unknownEvents.synthetic_future_event, 1);
    } finally {
      await store.close();
    }
    const document = JSON.parse(run(['doctor', '--json'], root).stdout) as {
      vendors: Array<{ vendor: string; unknownEvents: number }>;
    };
    assert.equal(document.vendors.find((vendor) => vendor.vendor === 'claude')?.unknownEvents, 1);
  });
});
