import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnEnv } from '../packages/cli/test/spawn-env.mjs';

const parameters = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'real-shape-store.json'), 'utf8'));
// Both digests are of the output with the price snapshot's id and date and every receipt id replaced, so a new snapshot
// moves neither. The values replaced are read from the output itself.
// Of the HTML, the five data sections byte for byte and the embedded report: the opening and the rest are words, and the
// Reconcile section is gone from 0.2.0. pricedPart and unpriced are new in 0.2.0 and are left out of both.
const BASE_FOUR_WEEK_HTML_STABLE_SHA256 = '3846508934de365be17c67844f31783a20c990e308a74223558da0c16bc8c765';
// The UTC receipt's printed body. Measured report children name UTC so day grouping is independent of the parent zone.
// A snapshot's list of price pages is left out as well: it moves with the snapshot.
const BASE_FULL_REPORT_RECEIPT_BODY_STABLE_SHA256 = 'f1215f43b28cd13419a90fe9d6e3cef6049e64cd8497473bcad18defe0788e5e';
const started = process.hrtime.bigint();
const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-memory-test-'));
const scratchEnv = {
  ...process.env,
  HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'profile'),
  APPDATA: path.join(root, 'appdata'), LOCALAPPDATA: path.join(root, 'local-appdata'),
  CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'), CODEX_HOME: path.join(root, 'codex-config'),
  AIPLANAUDIT_HOME: path.join(root, 'audit-home'),
  XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
};
const figures = {};

// The output with the snapshot's id, its date (a receipt prints none) and every receipt id replaced. Each must be there.
function withoutSnapshot(text, { priceSnapshotId, priceSnapshotDate }) {
  assert.match(priceSnapshotId, /^p-\d{4}$/, 'the output names no price snapshot');
  assert.ok(text.includes(priceSnapshotId), `the output does not carry ${priceSnapshotId}`);
  assert.match(text, /r-[0-9a-f]{24}/, 'the output carries no receipt id');
  let stable = text.replaceAll(priceSnapshotId, 'p-<snapshot>').replace(/r-[0-9a-f]{24}/g, 'r-<receipt>');
  if (priceSnapshotDate !== undefined) {
    assert.match(priceSnapshotDate, /^\d{4}-\d{2}-\d{2}$/, 'the output gives no price snapshot date');
    assert.ok(text.includes(priceSnapshotDate), `the output does not carry ${priceSnapshotDate}`);
    stable = stable.replaceAll(priceSnapshotDate, '<snapshot date>');
  }
  return stable;
}

const stableDigest = (text, snapshot) => createHash('sha256').update(withoutSnapshot(text, snapshot)).digest('hex');
const withoutFields = (value, fields) => JSON.stringify(value, (field, held) => fields.includes(field) ? undefined : held);

// The HTML from the first data section to the end of the last one.
function dataSections(html) {
  const start = html.indexOf('<section id="activity"');
  const ends = ['<section id="reconcile"', '<footer'].map((mark) => html.indexOf(mark, start)).filter((index) => index > start);
  assert.ok(start > 0 && ends.length > 0, 'the HTML has no data sections');
  const sections = html.slice(start, Math.min(...ends)).trim();
  for (const id of ['activity', 'totals', 'cache', 'quota', 'rates']) assert.ok(sections.includes(`<section id="${id}"`), `the HTML has no section ${id}`);
  return sections;
}

function run(args, env = scratchEnv) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: spawnEnv(env) });
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function runAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: spawnEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal, stdout, stderr }));
  });
}

function measure(store, output, { forceWasm = false, mode = 'cli', since, until } = {}) {
  const stdout = run(['scripts/measure-export-memory.mjs', store, output, '2026-03-05T23:59:59.000Z',
    path.resolve('.'), mode, ...(since ? [since, until] : [])], {
    ...scratchEnv, ...(forceWasm ? { AIPLANAUDIT_FORCE_WASM: '1' } : {}),
  });
  return JSON.parse(stdout);
}

async function measureTelemetryShow(fullStore) {
  const store = path.join(root, 'telemetry-show-store');
  await cp(fullStore, store, { recursive: true });
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(204);
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await runAsync([
      'scripts/measure-export-memory.mjs', store, path.join(root, 'unused-show-output'),
      '2026-03-05T23:59:59.000Z', path.resolve('.'), 'show',
    ], {
      ...scratchEnv,
      AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl,
      AIPLANAUDIT_UPDATE_CHECK: 'off', // UC11: the update check is off, so no feed request lands on this counter.
      AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: baseUrl,
    });
    assert.equal(result.exitCode, 0, result.stderr || `telemetry show measurement ended with ${result.signal}`);
    const measurement = JSON.parse(result.stdout);
    assert.equal(measurement.exitCode, 0);
    assert.equal(measurement.schema, 'aiplanaudit.telemetry.v1');
    assert.equal(requests, 0, `telemetry show made ${requests} network requests`);
    return { peakMiB: measurement.peakMiB, wallSeconds: measurement.wallSeconds };
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function measureReport(fullStore, mode) {
  const store = path.join(root, `${mode}-store`);
  await cp(fullStore, store, { recursive: true });
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(204);
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await runAsync([
      'scripts/measure-export-memory.mjs', store, path.join(root, `${mode}-output`),
      '2026-03-05T23:59:59.000Z', path.resolve('.'), mode,
    ], {
      ...scratchEnv,
      TZ: 'UTC',
      // The daily send runs in the measured process after its output: the opt-out keeps this a measure of the command alone.
      DO_NOT_TRACK: '1',
      AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl,
      AIPLANAUDIT_UPDATE_CHECK: 'off', // UC11: the update check is off, so no feed request lands on this counter.
      AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: baseUrl,
    });
    assert.equal(result.exitCode, 0, result.stderr || `${mode} measurement ended with ${result.signal}`);
    const measurement = JSON.parse(result.stdout);
    assert.equal(measurement.exitCode, 0);
    assert.match(measurement.receiptId, /^r-[0-9a-f]{24}$/);
    assert.equal(requests, 0, `${mode} made ${requests} network requests`);
    // The report stored its receipt in this copy of the store: print it from there.
    const printed = run(['packages/cli/bin/aiplanaudit.js', 'receipt', measurement.receiptId, '--json', '--store', store],
      { ...scratchEnv, TZ: 'UTC', DO_NOT_TRACK: '1' }).trim();
    const receipt = JSON.parse(printed);
    assert.equal(receipt.id, measurement.receiptId);
    assert.ok(receipt.priceSources.length > 0 && receipt.priceSources.every((source) => source.startsWith('https://')), 'the receipt names no price pages');
    return { peakMiB: measurement.peakMiB, wallSeconds: measurement.wallSeconds,
      receiptId: measurement.receiptId, receiptBodyDigest: stableDigest(withoutFields(receipt, ['pricedPart', 'unpriced', 'priceSources']), { priceSnapshotId: receipt.priceSnapshotId }),
      outputSha256: measurement.outputSha256 };
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function measureScan(fullStore) {
  const store = path.join(root, 'scan-store');
  await cp(fullStore, store, { recursive: true });
  await cp(path.resolve('packages/engine/src/readers/claude/fixtures/2.1.325/home'), scratchEnv.CLAUDE_CONFIG_DIR,
    { recursive: true });
  await cp(path.resolve('packages/engine/src/readers/codex/fixtures/0.166.0/home'), scratchEnv.CODEX_HOME,
    { recursive: true });
  const cursorHome = process.platform === 'darwin'
    ? path.join(scratchEnv.HOME, 'Library', 'Application Support', 'Cursor')
    : process.platform === 'win32'
      ? path.join(scratchEnv.APPDATA, 'Cursor')
      : path.join(scratchEnv.XDG_CONFIG_HOME, 'Cursor');
  await cp(path.resolve('packages/engine/src/readers/cursor/fixtures/3.30.14/home'), cursorHome, { recursive: true });
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(204);
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await runAsync([
      'scripts/measure-export-memory.mjs', store, path.join(root, 'unused-scan-output'),
      '2026-03-05T23:59:59.000Z', path.resolve('.'), 'scan',
    ], {
      ...scratchEnv,
      TZ: 'UTC',
      // The daily send runs in the measured process after its output: the opt-out keeps this a measure of the command alone.
      DO_NOT_TRACK: '1',
      AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl,
      AIPLANAUDIT_UPDATE_CHECK: 'off', // UC11: the update check is off, so no feed request lands on this counter.
      AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: baseUrl,
    });
    assert.equal(result.exitCode, 0, result.stderr || `scan measurement ended with ${result.signal}`);
    const measurement = JSON.parse(result.stdout);
    assert.equal(measurement.exitCode, 0);
    assert.equal(measurement.driver, 'better-sqlite3');
    assert.ok(measurement.recordsAdded > 0, 'scan added no fixture records');
    assert.equal(requests, 0, `scan made ${requests} network requests`);
    return { peakMiB: measurement.peakMiB, wallSeconds: measurement.wallSeconds, driver: measurement.driver,
      recordsAdded: measurement.recordsAdded };
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

// A whole scan of real-size homes, fresh and repeat, against the single-vendor scans of the same homes. The whole
// scan must cost little more than its largest reader: a reader that loads every record in the store shows as the
// gap. Claude and Codex are the readers with volume; a Cursor-only scan is not a fair yardstick, because before the
// fix it loaded the whole store itself (429.6 MiB on the full fixture against Claude's 214.2 MiB).
// The gap is bounded in MiB, not as a ratio. Reading in 1 MiB pieces took the largest single-vendor scan at this scale
// from about 130 to 120 MiB, while the whole scan's peak is set by the V8 heap: on Node 24 the heap grows once more in
// the Codex phase of a whole scan (heapTotal 25.9 to 42.4 MiB, live heap at most 21 MiB, 7 MiB after a full GC at the
// Claude to Codex boundary: nothing held across readers), a step the shorter single-vendor scans never reach. So the
// ratio rose to 1.26-1.27 on macOS with Node 24 while the gap is no accumulation. Gaps seen at this scale: Linux
// -2.3 to 8.2 MiB on Node 22 and on Node 24 before the pieces, 16.9 to 25.9 MiB on Node 24 with them (fresh, the 9
// Node 24 runs of the j6 bound job and its narrow read); macOS at most 16.7 MiB on Node 22 and 33.0 MiB on Node 24.
// The worst, 33.0, plus one more such heap step, 16.5, is 49.5: 50 MiB.
// A copy of every piece read, held across the readers, measured a gap of 59.8 MiB on Node 22 and 63.5 on Node 24 (the
// Codex home is 59.7 MiB here), red against 50; its ratio was 1.09 to 1.10, which 1.25 let through.
// One gap bound for both Nodes: the worst Node 22 gap seen is 17.3 MiB (macOS repeat; CI macOS 15.6, Linux at most
// 9.0), and a store holding every third raw event across the readers moved the Node 22 gap only to 23.8 MiB. A Node 22
// bound that catches it must sit under 23.8, less than 6.5 MiB over 17.3, while one Mac's Node 22 gaps alone spread
// 8.0 MiB (9.3 to 17.3). The 16.5 MiB margin in the 50 is the Node 24 heap step, which Node 22 does not take, so a
// Node 22 margin would be that spread, and 6.5 is under it.
// The gap cannot see a hold that every scan carries, single-vendor scans too: the store holding every third raw event
// (about 106 MiB of strings) took the whole fresh peak from 123.6 to 267.9 MiB on Node 22 and from 146.3 to 419.1 MiB
// on Node 24, gaps 23.8 and 33.2, green. So the whole peak has its own bound, for the fresh scan and the repeat. Clean
// whole peaks at this scale: at most 146.8 MiB on Linux and 156.7 MiB on macOS. The worst, 156.7, plus one more heap step
// as above, 16.5, is 173.2: 180 MiB. The bound was 225 before, to sit above a macOS repeat that peaked at 217.0 MiB
// (a4e5256); that was a build before the 1 MiB pieces and is not one that ships. 225 was too wide: a scan that peaked at
// 197 to 204 MiB on Linux under Node 22 passed it, where one that peaked at 355 MiB on macOS under Node 24 did not.
const WHOLE_SCAN_SCALE = 0.5;
const WHOLE_SCAN_GAP_MIB = 50;
const WHOLE_SCAN_PEAK_MIB = 180;

async function measureWholeScan() {
  const sectionStarted = process.hrtime.bigint();
  const homes = path.join(root, 'real-size-homes');
  const homesEnv = {
    ...scratchEnv, TZ: 'UTC',
    // As above: the daily send would run in the measured process after its output.
    DO_NOT_TRACK: '1',
    HOME: path.join(homes, 'home'), USERPROFILE: path.join(homes, 'home'), APPDATA: path.join(homes, 'appdata'),
    XDG_CONFIG_HOME: path.join(homes, 'xdg-config'), CLAUDE_CONFIG_DIR: path.join(homes, 'claude'),
    CODEX_HOME: path.join(homes, 'codex'),
  };
  const built = JSON.parse(run(['scripts/build-real-size-homes.mjs', homes, String(WHOLE_SCAN_SCALE)]));
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(204);
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const scan = async (store, vendor) => {
      const result = await runAsync([
        'scripts/measure-export-memory.mjs', store, path.join(root, 'unused-scan-output'),
        '2026-03-05T23:59:59.000Z', path.resolve('.'), 'scan', ...(vendor ? [vendor] : []),
      ], {
        ...homesEnv,
        AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl,
        AIPLANAUDIT_UPDATE_CHECK: 'off', // UC11: the update check is off, so no feed request lands on this counter.
        AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: baseUrl,
      });
      assert.equal(result.exitCode, 0, result.stderr || `scan ${vendor ?? 'whole'} ended with ${result.signal}`);
      const measurement = JSON.parse(result.stdout);
      assert.equal(measurement.driver, 'better-sqlite3');
      return { peakMiB: measurement.peakMiB, wallSeconds: measurement.wallSeconds, recordsAdded: measurement.recordsAdded };
    };
    const onCopy = async (from, name, work) => {
      const store = path.join(root, name);
      if (from) await cp(from, store, { recursive: true });
      try { return await work(store); } finally { await rm(store, { recursive: true, force: true }); }
    };
    const vendors = ['claude', 'codex'];
    const freshStore = path.join(root, 'whole-scan-fresh-store');
    const fresh = await scan(freshStore);
    assert.equal(fresh.recordsAdded, built.claude.records + built.codex.records + built.cursor.records);
    const freshVendors = {};
    for (const vendor of vendors) freshVendors[vendor] = await onCopy(undefined, `fresh-${vendor}-store`, (store) => scan(store, vendor));
    const grown = JSON.parse(run(['scripts/build-real-size-homes.mjs', homes, String(WHOLE_SCAN_SCALE), '--repeat']));
    const repeat = await onCopy(freshStore, 'whole-scan-repeat-store', (store) => scan(store));
    assert.equal(repeat.recordsAdded, grown.claude.repeatRecords);
    const repeatVendors = {};
    for (const vendor of vendors) repeatVendors[vendor] = await onCopy(freshStore, `repeat-${vendor}-store`, (store) => scan(store, vendor));
    await rm(freshStore, { recursive: true, force: true });
    await rm(homes, { recursive: true, force: true });
    assert.equal(requests, 0, `scan made ${requests} network requests`);
    const largest = (figures) => Math.max(...Object.values(figures).map((figure) => figure.peakMiB));
    return { scale: WHOLE_SCAN_SCALE, seconds: Number(process.hrtime.bigint() - sectionStarted) / 1_000_000_000, fresh, freshVendors, repeat, repeatVendors,
      freshRatio: fresh.peakMiB / largest(freshVendors), repeatRatio: repeat.peakMiB / largest(repeatVendors),
      freshGap: fresh.peakMiB - largest(freshVendors), repeatGap: repeat.peakMiB - largest(repeatVendors) };
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const expectedCount = (value, scale) => value === 0 ? 0 : Math.max(1, Math.round(value * scale));
const within = (actual, expected, label) => {
  if (expected === 0) {
    assert.equal(actual, 0, `${label} ${actual} is not zero`);
    return;
  }
  const difference = Math.abs(actual - expected) / expected;
  assert.ok(difference <= parameters.tolerancePercent / 100,
    `${label} ${actual} is outside ${parameters.tolerancePercent}% of ${expected}`);
};

function assertShape(summary, scale) {
  for (const [table, shape] of Object.entries(parameters.tables)) {
    within(summary.tables[table], table === 'meta' ? shape.rows : expectedCount(shape.rows, scale), `${table} rows`);
  }
  for (const [vendor, provider] of Object.entries(parameters.providers)) {
    within(summary.envelope[vendor].p50, provider.envelope.p50, `${vendor} envelope p50`);
    within(summary.envelope[vendor].p99, provider.envelope.p99, `${vendor} envelope p99`);
    within(summary.recordsPerSession[vendor].p50, provider.recordsPerSession.p50, `${vendor} records per session p50`);
    within(summary.recordsPerSession[vendor].p99, provider.recordsPerSession.p99, `${vendor} records per session p99`);
    within(summary.sessions[vendor], expectedCount(provider.sessions, scale), `${vendor} sessions`);
  }
  within(summary.envelope.all.p50, parameters.tables.rawEvents.textColumns.envelope.p50, 'all envelope p50');
  within(summary.envelope.all.p99, parameters.tables.rawEvents.textColumns.envelope.p99, 'all envelope p99');
  within(summary.projects, expectedCount(parameters.projects, scale), 'projects');
  within(summary.observationWindowRecords, expectedCount(parameters.observationWindowRecords, scale), 'observation window records');
  for (const [label, window] of Object.entries(parameters.quotaWindows)) {
    within(summary.quotaWindows[label], expectedCount(window.rows, scale), `${label} quota observations`);
  }
  within(summary.sizeBytes, parameters.file.sizeBytes * scale, 'store size');
}

try {
  run(['scripts/build.mjs']);
  const fullStore = path.join(root, 'full-store');
  const tenthStore = path.join(root, 'tenth-store');
  const fullShape = JSON.parse(run(['scripts/build-real-shape-store.mjs', fullStore, '1']));
  const tenthShape = JSON.parse(run(['scripts/build-real-shape-store.mjs', tenthStore, '0.1']));
  figures.fullShape = fullShape;
  figures.tenthShape = tenthShape;
  assertShape(fullShape, 1);
  assertShape(tenthShape, 0.1);

  const nativeFull = measure(fullStore, path.join(root, 'native-full.html'));
  const nativeSevenDay = measure(fullStore, path.join(root, 'native-seven-day.html'), fullShape.sevenDay);
  const nativeTenth = measure(tenthStore, path.join(root, 'native-tenth.html'));
  const ratio = nativeFull.peakMiB / nativeTenth.peakMiB;
  Object.assign(figures, { nativeFull, nativeSevenDay, nativeTenth, ratio });
  process.stderr.write(`memory probe: native full ${nativeFull.peakMiB.toFixed(2)} MiB, native seven day ${nativeSevenDay.peakMiB.toFixed(2)} MiB, native tenth ${nativeTenth.peakMiB.toFixed(2)} MiB, ratio ${ratio.toFixed(4)}\n`);
  assert.equal(nativeFull.records, parameters.tables.records.rows);
  assert.equal(nativeFull.sessions, parameters.providers.claude.sessions + parameters.providers.codex.sessions);
  assert.ok(nativeFull.peakMiB <= 512, `native full peak ${nativeFull.peakMiB.toFixed(2)} MiB exceeds 512 MiB`);
  assert.ok(nativeSevenDay.peakMiB <= 512, `native seven day peak ${nativeSevenDay.peakMiB.toFixed(2)} MiB exceeds 512 MiB`);
  assert.ok(ratio <= 1.25, `native peak ratio ${ratio.toFixed(4)} exceeds 1.25`);
  assert.equal(nativeFull.totalsEqual, true);
  assert.equal(nativeSevenDay.totalsEqual, true);
  assert.equal(nativeTenth.totalsEqual, true);

  const reportJson = await measureReport(fullStore, 'report-json');
  Object.assign(figures, { reportJson });
  process.stderr.write(`memory probe: report JSON ${reportJson.peakMiB.toFixed(2)} MiB\n`);
  assert.ok(reportJson.peakMiB <= 512,
    `report peak ${reportJson.peakMiB.toFixed(2)} MiB exceeds 512 MiB`);
  assert.equal(reportJson.receiptBodyDigest, BASE_FULL_REPORT_RECEIPT_BODY_STABLE_SHA256, 'whole-store report JSON receipt changed');

  const reportTable = await measureReport(fullStore, 'report-table');
  Object.assign(figures, { reportTable });
  process.stderr.write(`memory probe: report table ${reportTable.peakMiB.toFixed(2)} MiB\n`);
  assert.ok(reportTable.peakMiB <= 512,
    `report peak ${reportTable.peakMiB.toFixed(2)} MiB exceeds 512 MiB`);
  assert.equal(reportTable.receiptBodyDigest, BASE_FULL_REPORT_RECEIPT_BODY_STABLE_SHA256, 'whole-store report table receipt changed');
  // A receipt's id also covers every record, which its printed body leaves out: the two runs must give one id.
  assert.equal(reportTable.receiptId, reportJson.receiptId, 'the report JSON and table runs gave different receipt ids');

  const scan = await measureScan(fullStore);
  Object.assign(figures, { scan });
  process.stderr.write(`memory probe: scan ${scan.peakMiB.toFixed(2)} MiB\n`);
  assert.ok(scan.peakMiB <= 512,
    `scan peak ${scan.peakMiB.toFixed(2)} MiB exceeds 512 MiB`);

  const wholeScan = await measureWholeScan();
  Object.assign(figures, { wholeScan });
  process.stderr.write(`memory probe: whole scan at scale ${wholeScan.scale}: fresh ${wholeScan.fresh.peakMiB.toFixed(2)} MiB (ratio ${wholeScan.freshRatio.toFixed(4)}, gap ${wholeScan.freshGap.toFixed(2)} MiB), repeat ${wholeScan.repeat.peakMiB.toFixed(2)} MiB (ratio ${wholeScan.repeatRatio.toFixed(4)}, gap ${wholeScan.repeatGap.toFixed(2)} MiB)\n`);
  for (const form of ['fresh', 'repeat']) {
    assert.ok(wholeScan[`${form}Gap`] <= WHOLE_SCAN_GAP_MIB,
      `whole ${form} scan peak is ${wholeScan[`${form}Gap`].toFixed(2)} MiB over its largest single-vendor scan, over ${WHOLE_SCAN_GAP_MIB} MiB`);
    assert.ok(wholeScan[form].peakMiB <= WHOLE_SCAN_PEAK_MIB,
      `whole ${form} scan peak ${wholeScan[form].peakMiB.toFixed(2)} MiB exceeds ${WHOLE_SCAN_PEAK_MIB} MiB at scale ${wholeScan.scale}`);
    assert.ok(wholeScan[form].peakMiB <= 512, `whole ${form} scan peak ${wholeScan[form].peakMiB.toFixed(2)} MiB exceeds 512 MiB`);
  }

  const telemetryShow = await measureTelemetryShow(fullStore);
  Object.assign(figures, { telemetryShow });
  process.stderr.write(`memory probe: telemetry show ${telemetryShow.peakMiB.toFixed(2)} MiB\n`);
  assert.ok(telemetryShow.peakMiB <= 512,
    `telemetry show peak ${telemetryShow.peakMiB.toFixed(2)} MiB exceeds 512 MiB`);

  const fallbackRefusal = measure(fullStore, path.join(root, 'wasm-refused.html'), { forceWasm: true, mode: 'refusal' });
  Object.assign(figures, { fallbackRefusal });
  const refusalMessage = 'aiplanaudit: The WASM SQLite fallback cannot safely open stores larger than 64 MiB. If AIPLANAUDIT_FORCE_WASM is set, unset it; otherwise use a machine with a prebuilt SQLite driver or a new folder with --store.\n';
  assert.equal(fallbackRefusal.exitCode, 2, fallbackRefusal.stderr);
  assert.equal(fallbackRefusal.stderr, refusalMessage);
  assert.equal(fallbackRefusal.bytes, 0, 'refused fallback export wrote output');
  assert.equal(fallbackRefusal.receiptsAfter, fallbackRefusal.receiptsBefore, 'refused fallback export stored a receipt');

  const fixtureStore = path.join(root, 'four-week-store');
  run(['scripts/build-four-week-fixture.mjs', fixtureStore]);
  const streamedFile = path.join(root, 'streamed.html');
  const bufferedFile = path.join(root, 'buffered.html');
  const streamed = measure(fixtureStore, streamedFile, { mode: 'stream' });
  measure(fixtureStore, bufferedFile, { mode: 'buffered' });
  const streamedBytes = await readFile(streamedFile);
  const byteIdentical = streamedBytes.equals(await readFile(bufferedFile));
  assert.equal(byteIdentical, true, 'streamed HTML differs from the buffered HTML bytes');
  const html = streamedBytes.toString('utf8');
  const embeddedSource = /id="report-data">([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(embeddedSource, 'streamed HTML has no embedded report');
  const embedded = JSON.parse(embeddedSource);
  const baseDigest = stableDigest(`${dataSections(html)}\n${withoutFields(embedded, ['pricedPart', 'unpriced'])}`, { priceSnapshotId: embedded.coverage.priceSnapshotId,
    priceSnapshotDate: String(embedded.coverage.priceSnapshotDate) });
  assert.equal(baseDigest, BASE_FOUR_WEEK_HTML_STABLE_SHA256, 'the data sections or the embedded report of the streamed HTML differ from the starting ones');
  const cli = spawnSync(process.execPath, ['packages/cli/bin/aiplanaudit.js', 'report', '--by', 'day', '--json', '--no-scan', '--store', fixtureStore], {
    encoding: 'utf8', env: spawnEnv(scratchEnv),
  });
  assert.equal(cli.status, 0, cli.stderr);
  const report = JSON.parse(cli.stdout);
  const totalsEqual = JSON.stringify(embedded.rows) === JSON.stringify(report.rows)
    && streamed.totalsEqual === true;
  assert.equal(totalsEqual, true, 'embedded totals differ from report --json');
  Object.assign(figures, { byteIdentical, baseDigest, totalsEqual });
} finally {
  figures.wallSeconds = Number(process.hrtime.bigint() - started) / 1_000_000_000;
  process.stdout.write(`${JSON.stringify(figures)}\n`);
  await rm(root, { recursive: true, force: true });
}
