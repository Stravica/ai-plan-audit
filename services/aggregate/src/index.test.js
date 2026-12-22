// The network guard first: this file reaches no non-loopback host, whichever runner starts it.
import '../../../packages/cli/test/process-network-guard.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { Miniflare } from 'miniflare';
import { spawnEnv } from '../../../packages/cli/test/spawn-env.mjs';

const serviceRoot = path.resolve('services', 'aggregate');
const sourceFile = path.join(serviceRoot, 'src', 'index.js');
const migrationFile = path.join(serviceRoot, 'migrations', '0001_daily_payloads.sql');
const configFile = path.join(serviceRoot, 'wrangler.toml');
const maxRequestBytes = 64 * 1024;
const missingWorker = `
export default {
  fetch() { return new Response('not found', { status: 404 }); },
  scheduled() {}
};
`;

let miniflare;
let server;
let baseUrl;
let database;
const syntheticInstallIds = new Map();

function syntheticInstallId(label) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(label)) return label;
  const found = syntheticInstallIds.get(label);
  if (found) return found;
  const id = `00000000-0000-4000-8000-${String(syntheticInstallIds.size + 1).padStart(12, '0')}`;
  syntheticInstallIds.set(label, id);
  return id;
}

async function optionalFile(file, fallback) {
  try { return await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function forward(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const target = new URL(request.url ?? '/', baseUrl);
  const headers = Object.fromEntries(Object.entries(request.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]));
  const workerResponse = await miniflare.dispatchFetch(target, {
    method: request.method,
    headers,
    body: chunks.length === 0 ? undefined : Buffer.concat(chunks),
  });
  response.writeHead(workerResponse.status, Object.fromEntries(workerResponse.headers));
  response.end(Buffer.from(await workerResponse.arrayBuffer()));
}

function payload(installId, overrides = {}) {
  return {
    schema: 'aiplanaudit.telemetry.v1',
    installId: syntheticInstallId(installId),
    calendarDay: utcCalendarDay(0),
    cliVersion: '0.1.0',
    osFamily: 'linux',
    vendorsPresent: ['codex'],
    models: [{ vendor: 'codex', model: 'gpt-5', tokenBucket: '10k-100k', apiUsdBucket: '1-10' }],
    quotaExchangeRateBuckets: [{ vendor: 'codex', windowLabel: '5h', model: null, tokensPerPercentBucket: '<10k' }],
    daysHistoryHeld: 14,
    ...overrides,
  };
}

function utcCalendarDay(dayOffset) {
  const instant = new Date(Date.now() + dayOffset * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(instant);
}

async function post(body) {
  return fetch(new URL('/api/v1/aggregate', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function sizedPayloadBody(installId, bytes) {
  const value = payload(installId, { cliVersion: '0.1.0+' });
  const bodyWithoutPadding = JSON.stringify(value);
  const paddingLength = bytes - Buffer.byteLength(bodyWithoutPadding);
  assert.ok(paddingLength > 0);
  value.cliVersion += 'a'.repeat(paddingLength);
  const body = JSON.stringify(value);
  assert.equal(Buffer.byteLength(body), bytes);
  return body;
}

before(async () => {
  const script = await optionalFile(sourceFile, missingWorker);
  miniflare = new Miniflare({
    modules: true,
    script,
    compatibilityDate: '2026-08-06',
    d1Databases: { DB: 'aggregate-test' },
    // The deploy sets ACCEPTING to "true"; the T9 cases start their own Workers without it.
    bindings: { ACCEPTING: 'true' },
  });
  database = await miniflare.getD1Database('DB');
  const migration = await optionalFile(migrationFile, 'SELECT 1;');
  await database.exec(migration);
  server = createServer((request, response) => {
    forward(request, response).catch((error) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (miniflare) await miniflare.dispose();
});

test('POST upserts one payload per install id and calendar day', async () => {
  const first = await post(payload('install-upsert', { daysHistoryHeld: 14 }));
  assert.equal(first.status, 202);
  const second = await post(payload('install-upsert', { daysHistoryHeld: 30 }));
  assert.equal(second.status, 202);
  const row = await database.prepare("SELECT COUNT(*) AS count, MAX(json_extract(payload, '$.daysHistoryHeld')) AS days FROM daily_payloads WHERE install_id = ?")
    .bind(syntheticInstallId('install-upsert')).first();
  assert.deepEqual(row, { count: 1, days: 30 });
  const stored = await database.prepare('SELECT install_id, calendar_day, payload FROM daily_payloads WHERE install_id = ?')
    .bind(syntheticInstallId('install-upsert')).first();
  assert.match(stored.calendar_day, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(Object.keys(stored).sort(), ['calendar_day', 'install_id', 'payload']);
  assert.doesNotMatch(JSON.stringify(stored), /T\d{2}:|city|region|latitude|longitude|timezone/i);
  const columns = await database.prepare('PRAGMA table_info(daily_payloads)').all();
  assert.deepEqual(columns.results.map((column) => column.name).sort(), ['calendar_day', 'install_id', 'payload', 'received_day']);
  const indexes = await database.prepare('PRAGMA index_list(daily_payloads)').all();
  assert.equal(indexes.results.some((index) => index.name === 'daily_payloads_by_day'), false, 'the migration still creates daily_payloads_by_day');
});

test('POST keeps different client calendar days and replays one day as an upsert', async () => {
  const installId = syntheticInstallId('install-client-days');
  const earlierDay = utcCalendarDay(-1);
  const currentDay = utcCalendarDay(0);
  const first = await post(payload(installId, { calendarDay: earlierDay, daysHistoryHeld: 14 }));
  const second = await post(payload(installId, { calendarDay: currentDay, daysHistoryHeld: 20 }));
  const replay = await post(payload(installId, { calendarDay: earlierDay, daysHistoryHeld: 30 }));
  assert.deepEqual([first.status, second.status, replay.status], [202, 202, 202]);
  const rows = await database.prepare(`
    SELECT calendar_day, json_extract(payload, '$.daysHistoryHeld') AS days
    FROM daily_payloads WHERE install_id = ? ORDER BY calendar_day
  `).bind(installId).all();
  assert.deepEqual(rows.results, [
    { calendar_day: earlierDay, days: 30 },
    { calendar_day: currentDay, days: 20 },
  ]);
});

test('POST refuses invalid and out-of-range client calendar days without writing', async () => {
  const installId = syntheticInstallId('install-invalid-days');
  const currentDay = utcCalendarDay(0);
  const invalidDays = [`${currentDay.slice(0, 8)}32`, utcCalendarDay(-31), utcCalendarDay(2)];
  for (const calendarDay of invalidDays) {
    const response = await post(payload(installId, { calendarDay }));
    assert.equal(response.status, 400);
  }
  const row = await database.prepare('SELECT COUNT(*) AS count FROM daily_payloads WHERE install_id = ?')
    .bind(installId).first();
  assert.deepEqual(row, { count: 0 });
});

test('POST refuses every key outside the telemetry field table without writing', async () => {
  const response = await post(payload('install-extra', { country: 'synthetic' }));
  assert.equal(response.status, 400);
  const row = await database.prepare('SELECT COUNT(*) AS count FROM daily_payloads WHERE install_id = ?')
    .bind('install-extra').first();
  assert.deepEqual(row, { count: 0 });
});

test('POST refuses a nested value outside the exact telemetry shapes', async () => {
  const invalid = payload('install-nested');
  invalid.models[0].exactTokens = 15_000;
  const response = await post(invalid);
  assert.equal(response.status, 400);
  const row = await database.prepare('SELECT COUNT(*) AS count FROM daily_payloads WHERE install_id = ?')
    .bind('install-nested').first();
  assert.deepEqual(row, { count: 0 });
});

test('POST refuses identifying shapes in constrained fields without writing', async (context) => {
  const unsafeShapes = [
    ['path', 'folder/segment'],
    ['address', 'user@invalid'],
    ['clock', '12:34'],
  ];
  const constrainedFields = [
    ['installId', (value, invalid) => { invalid.installId = value; }],
    ['cliVersion', (value, invalid) => { invalid.cliVersion = value; }],
    ['osFamily', (value, invalid) => { invalid.osFamily = value; }],
    ['vendorsPresent vendor', (value, invalid) => { invalid.vendorsPresent[0] = value; }],
    ['model vendor', (value, invalid) => { invalid.models[0].vendor = value; }],
    ['model name', (value, invalid) => { invalid.models[0].model = value; }],
    ['quota vendor', (value, invalid) => { invalid.quotaExchangeRateBuckets[0].vendor = value; }],
    ['quota windowLabel', (value, invalid) => { invalid.quotaExchangeRateBuckets[0].windowLabel = value; }],
    ['quota model', (value, invalid) => { invalid.quotaExchangeRateBuckets[0].model = value; }],
  ];

  await database.exec('DELETE FROM daily_payloads;');
  for (const [field, mutate] of constrainedFields) {
    for (const [shape, value] of unsafeShapes) {
      await context.test(`${field} rejects a ${shape} shape`, async () => {
        await database.exec('DELETE FROM daily_payloads;');
        const invalid = payload(`invalid-${field}-${shape}`);
        mutate(value, invalid);
        const response = await post(invalid);
        assert.equal(response.status, 400);
        const row = await database.prepare('SELECT COUNT(*) AS count FROM daily_payloads').first();
        assert.deepEqual(row, { count: 0 });
      });
    }
  }
});

test('POST stores a projection of validated fields', async () => {
  await database.exec('DELETE FROM daily_payloads;');
  const original = payload('install-projection');
  const reordered = Object.fromEntries(Object.entries({
    ...original,
    models: [Object.fromEntries(Object.entries(original.models[0]).reverse())],
    quotaExchangeRateBuckets: [Object.fromEntries(Object.entries(original.quotaExchangeRateBuckets[0]).reverse())],
  }).reverse());
  assert.equal((await post(reordered)).status, 202);
  const row = await database.prepare('SELECT payload FROM daily_payloads WHERE install_id = ?')
    .bind(original.installId).first();
  const stored = JSON.parse(row.payload);
  assert.deepEqual(Object.keys(stored), [
    'schema', 'installId', 'calendarDay', 'cliVersion', 'osFamily', 'vendorsPresent', 'models',
    'quotaExchangeRateBuckets', 'daysHistoryHeld',
  ]);
  assert.deepEqual(Object.keys(stored.models[0]), ['vendor', 'model', 'tokenBucket', 'apiUsdBucket']);
  assert.deepEqual(Object.keys(stored.quotaExchangeRateBuckets[0]), [
    'vendor', 'windowLabel', 'model', 'tokensPerPercentBucket',
  ]);
});

test('POST accepts cursor in vendors present and model rows', async () => {
  const installId = syntheticInstallId('install-cursor');
  const response = await post(payload(installId, {
    vendorsPresent: ['cursor'],
    models: [{ vendor: 'cursor', model: 'cursor-model', tokenBucket: '10k-100k', apiUsdBucket: '1-10' }],
    quotaExchangeRateBuckets: [],
  }));
  assert.equal(response.status, 202);
  const row = await database.prepare('SELECT COUNT(*) AS count FROM daily_payloads WHERE install_id = ?')
    .bind(installId).first();
  assert.deepEqual(row, { count: 1 });
});

test('POST bounds request bodies and telemetry arrays', async () => {
  await database.exec('DELETE FROM daily_payloads;');
  const acceptedBody = sizedPayloadBody('install-body-under-cap', maxRequestBytes - 1);
  const accepted = await fetch(new URL('/api/v1/aggregate', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: acceptedBody,
  });
  assert.equal(accepted.status, 202);

  const refusedInstallId = syntheticInstallId('install-body-over-cap');
  const refusedBody = sizedPayloadBody(refusedInstallId, maxRequestBytes + 1);
  const refused = await fetch(new URL('/api/v1/aggregate', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: refusedBody,
  });
  assert.equal(refused.status, 413);
  const refusedRow = await database.prepare('SELECT COUNT(*) AS count FROM daily_payloads WHERE install_id = ?')
    .bind(refusedInstallId).first();
  assert.deepEqual(refusedRow, { count: 0 });

  const models = Array.from({ length: 201 }, () => ({
    vendor: 'codex',
    model: 'gpt-5',
    tokenBucket: '10k-100k',
    apiUsdBucket: '1-10',
  }));
  const arrayInstallId = syntheticInstallId('install-array-over-cap');
  const arrayResponse = await post(payload(arrayInstallId, { models }));
  assert.equal(arrayResponse.status, 400);
  const arrayRow = await database.prepare('SELECT COUNT(*) AS count FROM daily_payloads WHERE install_id = ?')
    .bind(arrayInstallId).first();
  assert.deepEqual(arrayRow, { count: 0 });
});

test('S2: the scheduled handler publishes nothing and no public read route or published table exists', async () => {
  const worker = await miniflare.getWorker();
  for (let index = 0; index < 20; index += 1) {
    assert.equal((await post(payload(`install-no-publish-${index}`))).status, 202);
  }
  await worker.scheduled({ scheduledTime: Date.now() + 86_400_000, cron: '17 3 * * *' });
  assert.equal((await fetch(new URL('/aggregate/daily.json', baseUrl))).status, 404);
  const tables = await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'published_documents'").all();
  assert.deepEqual(tables.results, [], 'the migration still creates published_documents');
});

test('responses on accepted and refused paths have closed CORS and no cookie', async () => {
  for (const response of [
    await post(payload('install-cors')),
    await fetch(new URL('/unknown', baseUrl)),
    await fetch(new URL('/aggregate/daily.json', baseUrl)),
  ]) {
    assert.equal(response.headers.has('access-control-allow-origin'), false);
    assert.equal(response.headers.has('set-cookie'), false);
  }
});

test('unknown routes and methods are refused', async () => {
  assert.equal((await fetch(new URL('/unknown', baseUrl))).status, 404);
  assert.equal((await fetch(new URL('/api/v1/aggregate', baseUrl))).status, 404);
  assert.equal((await fetch(new URL('/aggregate/daily.json', baseUrl), { method: 'POST' })).status, 404);
});

// T8: every payload `telemetry show --json` builds, through the CLI entry point, on the shipped reader fixtures.
const cliBin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixtureRoot = path.resolve('packages', 'engine', 'src', 'readers');
const fixtureHomes = {
  claude: ['2.1.319', '2.1.325', '2.1.325-subagent'],
  codex: ['0.152.0', '0.153.4', '0.166.0'],
  cursor: ['3.30.14'],
};

function cursorHome(home) {
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Cursor');
  if (process.platform === 'win32') return path.join(home, 'appdata', 'Cursor');
  return path.join(home, 'xdg-config', 'Cursor');
}

async function fixturePayloads(root, name, homes) {
  const home = path.join(root, name);
  await mkdir(home, { recursive: true });
  if (homes.claude) await cp(path.join(fixtureRoot, 'claude', 'fixtures', homes.claude, 'home'), path.join(home, 'claude'), { recursive: true });
  if (homes.codex) await cp(path.join(fixtureRoot, 'codex', 'fixtures', homes.codex, 'home'), path.join(home, 'codex'), { recursive: true });
  if (homes.cursor) await cp(path.join(fixtureRoot, 'cursor', 'fixtures', homes.cursor, 'home'), cursorHome(home), { recursive: true });
  const environment = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata'),
    XDG_CONFIG_HOME: path.join(home, 'xdg-config'), XDG_DATA_HOME: path.join(home, 'xdg-data'),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'),
    AIPLANAUDIT_HOME: path.join(home, 'store') };
  delete environment.DO_NOT_TRACK;
  delete environment.AIPLANAUDIT_TELEMETRY;
  const runCli = (args) => spawnSync(process.execPath, [cliBin, ...args], { encoding: 'utf8', env: spawnEnv(environment) });
  const scan = runCli(['scan', '--json']);
  assert.equal(scan.status, 0, `${name}: scan: ${scan.stderr}`);
  const shown = runCli(['telemetry', 'show', '--json']);
  assert.equal(shown.status, 0, `${name}: telemetry show: ${shown.stderr}`);
  const parsed = JSON.parse(shown.stdout);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((document) => ({ name, body: JSON.stringify(document) }));
}

test('T8: every payload telemetry show --json builds on the shipped fixtures is accepted and stored as its projection, with no header or IP', async () => {
  const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-aggregate-'));
  try {
    const built = [];
    for (const [vendor, versions] of Object.entries(fixtureHomes)) {
      for (const version of versions) built.push(...await fixturePayloads(root, `${vendor}-${version}`, { [vendor]: version }));
    }
    built.push(...await fixturePayloads(root, 'all-vendors', { claude: '2.1.325', codex: '0.166.0', cursor: '3.30.14' }));
    assert.ok(built.length >= 8, `only ${built.length} payloads were built`);
    await database.exec('DELETE FROM daily_payloads;');
    const identifying = { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.9',
      cookie: 'synthetic-cookie=1', 'user-agent': 'synthetic-agent/1.0' };
    for (const { name, body } of built) {
      const response = await fetch(new URL('/api/v1/aggregate', baseUrl), {
        method: 'POST', headers: { 'content-type': 'application/json', ...identifying }, body,
      });
      assert.equal(response.status, 202, `${name}: the service refused the payload telemetry show built`);
      const sent = JSON.parse(body);
      const row = await database.prepare('SELECT * FROM daily_payloads WHERE install_id = ? AND calendar_day = ?')
        .bind(sent.installId, sent.calendarDay).first();
      assert.ok(row, `${name}: no stored row`);
      const stored = JSON.parse(row.payload);
      assert.deepEqual(Object.keys(stored).sort(), Object.keys(sent).sort(), `${name}: the stored payload is not the projection`);
      assert.deepEqual(stored, sent, `${name}: the stored payload differs from the validated fields sent`);
      const everything = JSON.stringify(row);
      for (const value of Object.values(identifying)) assert.equal(everything.includes(value), false, `${name}: the row holds ${value}`);
      assert.doesNotMatch(everything, /synthetic-agent|synthetic-cookie|203\.0\.113/);
    }
    const oversized = sizedPayloadBody('install-t8-oversized', maxRequestBytes + 1);
    assert.equal((await fetch(new URL('/api/v1/aggregate', baseUrl), { method: 'POST', headers: { 'content-type': 'application/json' }, body: oversized })).status, 413);
    const extraKey = { ...JSON.parse(built[0].body), country: 'synthetic' };
    assert.equal((await post(extraKey)).status, 400);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// T9: a second Worker per case, with ACCEPTING as given, so the main Worker's binding is untouched.
async function withWorker(bindings, migrate, run) {
  const worker = new Miniflare({
    modules: true,
    script: await optionalFile(sourceFile, missingWorker),
    compatibilityDate: '2026-08-06',
    d1Databases: { DB: `aggregate-t9-${Math.random().toString(16).slice(2)}` },
    bindings,
  });
  try {
    const db = await worker.getD1Database('DB');
    if (migrate) await db.exec(await optionalFile(migrationFile, 'SELECT 1;'));
    await run(worker, db);
  } finally {
    await worker.dispose();
  }
}

async function postTo(worker, body) {
  return worker.dispatchFetch('http://aggregate.invalid/api/v1/aggregate', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('T9: with ACCEPTING not "true" the service answers 503 with no body before any D1 statement', async () => {
  for (const [name, bindings] of [['absent', {}], ['false', { ACCEPTING: 'false' }], ['TRUE', { ACCEPTING: 'TRUE' }], ['yes', { ACCEPTING: 'yes' }]]) {
    // No migration: any statement fails, so a 503 here was answered before any D1 statement.
    await withWorker(bindings, false, async (worker) => {
      const response = await postTo(worker, payload(`install-t9-unmigrated-${name}`));
      assert.equal(response.status, 503, `ACCEPTING ${name}: answered ${response.status} on a database where any statement fails`);
      assert.equal(await response.text(), '', `ACCEPTING ${name}: the 503 carried a body`);
    });
    await withWorker(bindings, true, async (worker, db) => {
      const response = await postTo(worker, payload(`install-t9-migrated-${name}`));
      assert.equal(response.status, 503, `ACCEPTING ${name}: answered ${response.status}`);
      const row = await db.prepare('SELECT COUNT(*) AS count FROM daily_payloads').first();
      assert.deepEqual(row, { count: 0 }, `ACCEPTING ${name}: a row was written`);
    });
  }
});

test('T9: with ACCEPTING "true" and D1 failing, the service answers 5xx', async () => {
  await withWorker({ ACCEPTING: 'true' }, false, async (worker) => {
    const response = await postTo(worker, payload('install-t9-d1-failing'));
    assert.ok(response.status >= 500 && response.status <= 599, `answered ${response.status} with D1 failing`);
    await response.arrayBuffer();
  });
});

// T12: 13 calendar months before today in UTC. A day of month the earlier month lacks (29 to 31) has two readings,
// clamped to that month's end or carried into the next; there the test keeps only rows clear of both.
function retentionDays(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const iso = (time) => new Date(time).toISOString().slice(0, 10);
  const lastOfTarget = new Date(Date.UTC(year, month - 13 + 1, 0)).getUTCDate();
  const clamped = Date.UTC(year, month - 13, Math.min(day, lastOfTarget));
  const carried = Date.UTC(year, month - 13, day);
  return {
    today: iso(now.getTime()),
    twelveMonths: iso(Date.UTC(year, month - 12, Math.min(day, 28))),
    boundary: iso(carried),
    dayBefore: iso(clamped - 86_400_000),
    threeYears: iso(Date.UTC(year - 3, month, 1)),
  };
}

async function insertRow(db, installId, calendarDay) {
  const columns = (await db.prepare('PRAGMA table_info(daily_payloads)').all()).results.map((column) => column.name);
  const body = JSON.stringify(payload(installId, { calendarDay }));
  if (columns.includes('received_day')) {
    await db.prepare('INSERT INTO daily_payloads (install_id, calendar_day, payload, received_day) VALUES (?, ?, ?, ?)')
      .bind(installId, calendarDay, body, calendarDay).run();
  } else {
    await db.prepare('INSERT INTO daily_payloads (install_id, calendar_day, payload) VALUES (?, ?, ?)')
      .bind(installId, calendarDay, body).run();
  }
}

test('T12: the scheduled handler deletes every row more than 13 months before today in UTC and no other row', async () => {
  await database.exec('DELETE FROM daily_payloads;');
  const days = retentionDays();
  const rows = [
    ['retention-today', days.today], ['retention-twelve-months', days.twelveMonths], ['retention-boundary', days.boundary],
    ['retention-day-before', days.dayBefore], ['retention-three-years', days.threeYears],
  ];
  for (const [label, calendarDay] of rows) await insertRow(database, syntheticInstallId(label), calendarDay);
  const worker = await miniflare.getWorker();
  await worker.scheduled({ scheduledTime: Date.now(), cron: '17 3 * * *' });
  const left = await database.prepare('SELECT calendar_day FROM daily_payloads ORDER BY calendar_day').all();
  assert.deepEqual(left.results.map((row) => row.calendar_day), [days.boundary, days.twelveMonths, days.today],
    `rows left after the scheduled run, 13 months before ${days.today} read as ${days.boundary}`);
});

test('T14: the service sets the received day itself, in UTC, and the runbook delete by received day removes exactly those rows', async () => {
  await database.exec('DELETE FROM daily_payloads;');
  const today = utcCalendarDay(0);
  const installId = syntheticInstallId('install-received-day');
  assert.equal((await post(payload(installId, { calendarDay: utcCalendarDay(-1) }))).status, 202);
  const columns = (await database.prepare('PRAGMA table_info(daily_payloads)').all()).results.map((column) => column.name);
  assert.ok(columns.includes('received_day'), `daily_payloads has no received_day column: ${columns.join(', ')}`);
  const stored = await database.prepare('SELECT received_day FROM daily_payloads WHERE install_id = ?').bind(installId).first();
  assert.equal(stored.received_day, today);
  for (const key of ['receivedDay', 'received_day']) {
    assert.equal((await post(payload(syntheticInstallId(`install-sends-${key}`), { [key]: utcCalendarDay(-2) }))).status, 400);
  }
  // Flood days and one kept day, as the runbook finds them; with ACCEPTING false the service takes no new rows.
  for (const [label, receivedDay] of [['flood-a', utcCalendarDay(-3)], ['flood-b', utcCalendarDay(-3)], ['flood-c', utcCalendarDay(-2)], ['kept', utcCalendarDay(-4)]]) {
    await database.prepare('INSERT INTO daily_payloads (install_id, calendar_day, payload, received_day) VALUES (?, ?, ?, ?)')
      .bind(syntheticInstallId(`install-${label}`), utcCalendarDay(-5), JSON.stringify(payload(`install-${label}`)), receivedDay).run();
  }
  await withWorker({ ACCEPTING: 'false' }, false, async (worker) => {
    assert.equal((await postTo(worker, payload('install-during-recovery'))).status, 503);
  });
  const deleted = await database.prepare('DELETE FROM daily_payloads WHERE received_day IN (?, ?)')
    .bind(utcCalendarDay(-3), utcCalendarDay(-2)).run();
  assert.equal(deleted.meta.changes, 3);
  const left = await database.prepare('SELECT received_day FROM daily_payloads ORDER BY received_day').all();
  assert.deepEqual(left.results.map((row) => row.received_day), [utcCalendarDay(-4), today]);
});

// The real wrangler.toml, parsed: tables, arrays of tables, and string, boolean, number, array and inline-table values.
function parseToml(text) {
  const root = {};
  let current = root;
  const lines = text.split(/\r?\n/);
  const descend = (keys, arrayTable) => {
    let target = root;
    keys.forEach((key, index) => {
      const last = index === keys.length - 1;
      if (last && arrayTable) {
        target[key] ??= [];
        target[key].push({});
        target = target[key].at(-1);
      } else {
        target[key] ??= {};
        target = Array.isArray(target[key]) ? target[key].at(-1) : target[key];
      }
    });
    return target;
  };
  const splitKey = (key) => key.split('.').map((part) => part.trim().replace(/^"(.*)"$/, '$1'));
  const parseValue = (source) => {
    let at = 0;
    const space = () => { while (at < source.length && /[\s]/.test(source[at])) at += 1; };
    const value = () => {
      space();
      const char = source[at];
      if (char === '"') {
        const end = source.indexOf('"', at + 1);
        const result = source.slice(at + 1, end);
        at = end + 1;
        return result;
      }
      if (char === '[') {
        at += 1;
        const items = [];
        for (;;) {
          space();
          if (source[at] === ']') { at += 1; return items; }
          items.push(value());
          space();
          if (source[at] === ',') at += 1;
        }
      }
      if (char === '{') {
        at += 1;
        const table = {};
        for (;;) {
          space();
          if (source[at] === '}') { at += 1; return table; }
          const equals = source.indexOf('=', at);
          const keys = splitKey(source.slice(at, equals).trim());
          at = equals + 1;
          let target = table;
          for (const key of keys.slice(0, -1)) target = (target[key] ??= {});
          target[keys.at(-1)] = value();
          space();
          if (source[at] === ',') at += 1;
        }
      }
      const match = /^(true|false|-?\d+(?:\.\d+)?)/.exec(source.slice(at));
      assert.ok(match, `unsupported TOML value: ${source.slice(at, at + 40)}`);
      at += match[0].length;
      return match[0] === 'true' ? true : match[0] === 'false' ? false : Number(match[0]);
    };
    return value();
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\s+#.*$/, '').trim();
    if (line === '' || line.startsWith('#')) continue;
    const arrayTable = /^\[\[(.+)\]\]$/.exec(line);
    const table = /^\[(.+)\]$/.exec(line);
    if (arrayTable) { current = descend(splitKey(arrayTable[1]), true); continue; }
    if (table) { current = descend(splitKey(table[1]), false); continue; }
    const equals = line.indexOf('=');
    let source = line.slice(equals + 1).trim();
    const opens = (value) => (value.match(/[[{]/g) ?? []).length - (value.match(/[\]}]/g) ?? []).length;
    while (opens(source) > 0 && index + 1 < lines.length) {
      index += 1;
      source += ` ${lines[index].replace(/\s+#.*$/, '').trim()}`;
    }
    const keys = splitKey(line.slice(0, equals).trim());
    let target = current;
    for (const key of keys.slice(0, -1)) target = (target[key] ??= {});
    target[keys.at(-1)] = parseValue(source);
  }
  return root;
}

const placeholderId = '00000000-0000-0000-0000-000000000000';

function assertObservabilityOff(block, where) {
  assert.ok(block, `${where}: no observability block`);
  assert.equal(block.enabled, false, `${where}: observability.enabled`);
  assert.equal(block.logs?.enabled, false, `${where}: observability.logs.enabled`);
  assert.equal(block.logs?.invocation_logs, false, `${where}: observability.logs.invocation_logs`);
  assert.equal(block.traces?.enabled, false, `${where}: observability.traces.enabled`);
  assert.equal(block.issues?.enabled, false, `${where}: observability.issues.enabled`);
}

test('S1 config: no routes, workers_dev on, and the top level and [env.preview] each with their own D1 database, ACCEPTING "false" and the cron', async () => {
  const config = parseToml(await readFile(configFile, 'utf8'));
  const preview = config.env?.preview;
  assert.ok(preview, 'wrangler.toml has no [env.preview]');
  assert.equal(config.name, 'aiplanaudit-aggregate');
  assert.equal(config.routes, undefined, 'the top level still has routes');
  assert.equal(config.route, undefined, 'the top level still has a route');
  assert.equal(preview.routes, undefined, '[env.preview] has routes');
  assert.equal(preview.route, undefined, '[env.preview] has a route');
  assert.equal(config.workers_dev, true);
  assert.notEqual(preview.workers_dev, false, '[env.preview] turns workers_dev off');
  assert.deepEqual(config.d1_databases, [{ binding: 'DB', database_name: 'aiplanaudit-aggregate', database_id: placeholderId }]);
  assert.deepEqual(preview.d1_databases, [{ binding: 'DB', database_name: 'aiplanaudit-aggregate-preview', database_id: placeholderId }]);
  assert.equal(config.vars?.ACCEPTING, 'false');
  assert.equal(preview.vars?.ACCEPTING, 'false');
  assert.deepEqual(config.triggers?.crons, ['17 3 * * *']);
  assert.deepEqual(preview.triggers?.crons, ['17 3 * * *']);
});

test('S1 config: observability and logpush are off at the top level and in [env.preview], with no account, token or tail consumer', async () => {
  const text = await readFile(configFile, 'utf8');
  const config = parseToml(text);
  const preview = config.env?.preview;
  assert.ok(preview, 'wrangler.toml has no [env.preview]');
  assert.equal(config.logpush, false);
  assert.equal(preview.logpush, false, '[env.preview] logpush');
  assertObservabilityOff(config.observability, 'top level');
  assertObservabilityOff(preview.observability, '[env.preview]');
  for (const key of ['account_id', 'api_token', 'tail_consumers']) {
    assert.equal(config[key], undefined, `top level ${key}`);
    assert.equal(preview[key], undefined, `[env.preview] ${key}`);
  }
});
