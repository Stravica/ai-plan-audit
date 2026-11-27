import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { Miniflare } from 'miniflare';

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
  assert.deepEqual(columns.results.map((column) => column.name), ['install_id', 'calendar_day', 'payload']);
  const indexes = await database.prepare('PRAGMA index_list(daily_payloads)').all();
  assert.ok(indexes.results.some((index) => index.name === 'daily_payloads_by_day'));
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

test('scheduled publish hides 19 contributors and shows 20 distinct contributors', async () => {
  await database.exec('DELETE FROM daily_payloads; DELETE FROM published_documents;');
  for (let index = 0; index < 20; index += 1) {
    const models = [{ vendor: 'codex', model: 'shown-model', tokenBucket: '10k-100k', apiUsdBucket: '1-10' }];
    if (index < 19) models.push({ vendor: 'codex', model: 'hidden-model', tokenBucket: '<10k', apiUsdBucket: '<1' });
    assert.equal((await post(payload(`install-publish-${index}`, { models }))).status, 202);
  }
  const worker = await miniflare.getWorker();
  await worker.scheduled({ scheduledTime: Date.now() + 86_400_000, cron: '0 3 * * *' });
  const response = await fetch(new URL('/aggregate/daily.json', baseUrl));
  assert.equal(response.status, 200);
  const document = await response.json();
  assert.equal(document.schema, 'aiplanaudit.aggregate-daily.v1');
  assert.ok(document.cells.some((cell) => cell.model === 'shown-model' && cell.contributors === 20));
  assert.equal(document.cells.some((cell) => cell.model === 'hidden-model'), false);
  assert.deepEqual([...new Set(document.cells.map((cell) => cell.field))].sort(), [
    'apiUsdBucket', 'cliVersion', 'daysHistoryHeld', 'osFamily', 'tokenBucket',
    'tokensPerPercentBucket', 'vendorsPresent',
  ]);
  assert.doesNotMatch(JSON.stringify(document), /install-publish|installId/);
});

test('scheduled publish selects the latest complete UTC day', async () => {
  await database.exec('DELETE FROM daily_payloads; DELETE FROM published_documents;');
  const insert = database.prepare(`
    INSERT INTO daily_payloads (install_id, calendar_day, payload)
    VALUES (?, ?, ?)
  `);
  for (let index = 0; index < 25; index += 1) {
    const installId = `install-complete-day-${index}`;
    await insert.bind(installId, '2026-01-01', JSON.stringify(payload(installId))).run();
  }
  await insert.bind('install-partial-day', '2026-01-02', JSON.stringify(payload('install-partial-day'))).run();

  const worker = await miniflare.getWorker();
  await worker.scheduled({ scheduledTime: Date.UTC(2026, 0, 2, 3), cron: '0 3 * * *' });
  const response = await fetch(new URL('/aggregate/daily.json', baseUrl));
  assert.equal(response.status, 200);
  const document = await response.json();
  assert.equal(document.calendarDay, '2026-01-01');
  assert.ok(document.cells.some((cell) => cell.field === 'cliVersion' && cell.contributors === 25));
});

test('scheduled publish uses complementary suppression and keeps complete partitions', async () => {
  await database.exec('DELETE FROM daily_payloads; DELETE FROM published_documents;');
  for (let index = 0; index < 21; index += 1) {
    assert.equal((await post(payload(`install-complement-${index}`, {
      cliVersion: '9.9.9',
      osFamily: index < 20 ? 'linux' : 'darwin',
    }))).status, 202);
  }
  const worker = await miniflare.getWorker();
  await worker.scheduled({ scheduledTime: Date.now() + 86_400_000, cron: '0 3 * * *' });
  const suppressedResponse = await fetch(new URL('/aggregate/daily.json', baseUrl));
  assert.equal(suppressedResponse.status, 200);
  const suppressedDocument = await suppressedResponse.json();
  const publishedCounts = [...new Set(suppressedDocument.cells.map((cell) => cell.contributors))].sort((left, right) => left - right);
  const unsafeDifferences = publishedCounts.flatMap((left, index) => publishedCounts
    .slice(index + 1)
    .map((right) => right - left)
    .filter((difference) => difference > 0 && difference < 20));
  assert.deepEqual(unsafeDifferences, []);
  assert.equal(suppressedDocument.cells.some((cell) => cell.field === 'osFamily'), false);

  await database.exec('DELETE FROM daily_payloads; DELETE FROM published_documents;');
  for (let index = 0; index < 40; index += 1) {
    assert.equal((await post(payload(`install-complete-${index}`, {
      cliVersion: '9.9.9',
      osFamily: index < 20 ? 'linux' : 'darwin',
    }))).status, 202);
  }
  await worker.scheduled({ scheduledTime: Date.now() + 86_400_000, cron: '0 3 * * *' });
  const completeResponse = await fetch(new URL('/aggregate/daily.json', baseUrl));
  assert.equal(completeResponse.status, 200);
  const completeDocument = await completeResponse.json();
  assert.deepEqual(completeDocument.cells
    .filter((cell) => cell.field === 'osFamily')
    .map((cell) => [cell.bucket, cell.contributors])
    .sort(), [['darwin', 20], ['linux', 20]]);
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

test('unknown routes and methods are refused and configuration names only the intended route', async () => {
  assert.equal((await fetch(new URL('/unknown', baseUrl))).status, 404);
  assert.equal((await fetch(new URL('/api/v1/aggregate', baseUrl))).status, 404);
  assert.equal((await fetch(new URL('/aggregate/daily.json', baseUrl), { method: 'POST' })).status, 404);
  const config = await readFile(configFile, 'utf8');
  assert.match(config, /pattern = "aiplanaudit\.app\/api\/v1\/\*"/);
  assert.match(config, /pattern = "aiplanaudit\.app\/aggregate\/daily\.json"/);
  assert.equal([...config.matchAll(/pattern = /g)].length, 2);
});

test('worker configuration disables observability and logpush and uses placeholders', async () => {
  const config = await readFile(configFile, 'utf8');
  assert.match(config, /name = "aiplanaudit-aggregate"/);
  assert.match(config, /database_id = "00000000-0000-0000-0000-000000000000"/);
  assert.match(config, /crons = \["0 3 \* \* \*"\]/);
  assert.match(config, /logpush = false/);
  assert.match(config, /\[observability\][\s\S]*?enabled = false/);
  assert.match(config, /\[observability\.logs\][\s\S]*?enabled = false[\s\S]*?invocation_logs = false/);
  assert.match(config, /\[observability\.traces\][\s\S]*?enabled = false/);
  assert.match(config, /\[observability\.issues\][\s\S]*?enabled = false/);
  assert.doesNotMatch(config, /account_id|api_token|tail_consumers/);
});
