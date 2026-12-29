import assert from 'node:assert/strict';
import { access, chmod, cp, mkdir, readFile, readdir, readlink, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { assertSettingsPathInside, withTempFolder } from '../../engine/src/test-helpers.js';
import { acquireStoreLock } from '../../engine/src/store/index.js';
import { openStore, storeDigest } from '../../engine/src/store/index.js';
import { installRecordPath, readCaptureFailures, type StatuslineInstallRecord } from '../../engine/src/statusline/index.js';
import { formatStatuslineSettings as formatSettings } from '../src/verbs/statusline-settings.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixture = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home');
const codexFixture = path.resolve('packages', 'engine', 'src', 'readers', 'codex', 'fixtures', '0.166.0', 'home');

function run(args: string[], home: string, claudeHome: string, codexHome = path.join(path.dirname(claudeHome), 'codex-empty'),
  environment: NodeJS.ProcessEnv = {}) {
  const isolatedHome = path.dirname(home);
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', env: spawnEnv({ ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome,
      AIPLANAUDIT_HOME: home, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome, ...environment }),
  });
}

function runAsync(args: string[], home: string, claudeHome: string, environment: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const isolatedHome = path.dirname(home);
  const child = spawn(process.execPath, [bin, ...args], {
    env: spawnEnv({ ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome, AIPLANAUDIT_HOME: home,
      CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: path.join(isolatedHome, 'codex-empty'), ...environment }),
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function withPriceCheckServer(
  responses: Record<string, { status?: number; body: unknown }>,
  runTest: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request, response) => {
    const fixture = responses[request.url ?? ''];
    response.writeHead(fixture?.status ?? (fixture ? 200 : 404), { 'content-type': 'application/json' });
    response.end(JSON.stringify(fixture?.body ?? { error: 'not found' }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address() as AddressInfo;
    await runTest(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function withBothFixtures(runTest: (home: string, claudeHome: string, codexHome: string) => void | Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const claudeHome = path.join(root, 'claude');
    const codexHome = path.join(root, 'codex');
    await cp(fixture, claudeHome, { recursive: true });
    await cp(codexFixture, codexHome, { recursive: true });
    await runTest(path.join(root, 'store'), claudeHome, codexHome);
  });
}

async function withFixture(runTest: (home: string, claudeHome: string) => void | Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const claudeHome = path.join(root, 'claude');
    await cp(fixture, claudeHome, { recursive: true });
    await runTest(path.join(root, 'store'), claudeHome);
  });
}

async function statuslineSettingsFixture(root: string): Promise<{
  config: string; env: NodeJS.ProcessEnv; original: Buffer; store: string; target: string;
}> {
  const config = path.join(root, 'claude-config');
  const store = path.join(root, 'store');
  const codex = path.join(root, 'codex');
  const tempBin = path.join(root, 'bin');
  await Promise.all([mkdir(config), mkdir(codex), mkdir(tempBin)]);
  const target = path.join(config, 'settings.json');
  assertSettingsPathInside(root, target);
  const original = Buffer.from('{\n  "theme": "dark"\n}\n');
  await writeFile(target, original);
  const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
    AIPLANAUDIT_HOME: store, PATH: `${tempBin}${path.delimiter}${process.env.PATH ?? ''}` };
  if (process.platform !== 'win32') {
    const shim = path.join(tempBin, 'aiplanaudit');
    await writeFile(shim, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(bin).href)};\n`);
    await chmod(shim, 0o755);
  }
  return { config, env, original, store, target };
}

async function storeFiles(store: string): Promise<string[]> {
  try { return (await readdir(store, { recursive: true })).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function exactPayload(size: number): string {
  const payload = { rate_limits: { five_hour: { used_percentage: 11.25, resets_at: 1_798_000_000 },
    seven_day: { used_percentage: 22.5, resets_at: 1_798_600_000 } }, padding: '' };
  const emptySize = Buffer.byteLength(JSON.stringify(payload));
  payload.padding = 'x'.repeat(size - emptySize);
  const text = JSON.stringify(payload);
  assert.equal(Buffer.byteLength(text), size);
  return text;
}

const pause = async (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForPath(file: string, milliseconds = 1_000): Promise<void> {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    try { await access(file); return; } catch { await pause(20); }
  }
  throw new Error(`timed out waiting for ${path.basename(file)}`);
}

function childOutcome(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    child.once('error', () => resolve({ code: 1, signal: null }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

async function closeExportPipe(args: string[], store: string, root: string): Promise<{ code: number | null; stderr: string }> {
  const claudeHome = path.join(root, 'claude-empty');
  const codexHome = path.join(root, 'codex-empty');
  await Promise.all([mkdir(claudeHome, { recursive: true }), mkdir(codexHome, { recursive: true })]);
  const child = spawn(process.execPath, [bin, ...args, '--store', store], {
    env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, AIPLANAUDIT_HOME: store,
      CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout?.once('data', () => {
      child.stdout?.destroy();
      resolve();
    });
  });
  const outcome = await childOutcome(child);
  return { code: outcome.code, stderr };
}

// C7: runs the entry point on one home and reads stdout to the end, or destroys stdout on its first data and then
// allows the child 5 s from that close to end. A child still alive when the run fails is killed by its pid.
async function readerRun(args: string[], store: string, root: string, closeEarly: boolean): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  const claudeHome = path.join(root, 'claude-empty');
  const codexHome = path.join(root, 'codex-empty');
  await Promise.all([mkdir(claudeHome, { recursive: true }), mkdir(codexHome, { recursive: true })]);
  const child = spawn(process.execPath, [bin, ...args, '--store', store], {
    env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, AIPLANAUDIT_HOME: store,
      CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  const chunks: Buffer[] = [];
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  try {
    if (!closeEarly) {
      child.stdout?.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      const code = await ended;
      return { code, stdout: Buffer.concat(chunks), stderr };
    }
    await Promise.race([ended.then(() => undefined), new Promise<void>((resolve) => {
      child.stdout?.once('data', () => {
        child.stdout?.destroy();
        resolve();
      });
    })]);
    const code = await within(ended, 5_000);
    return { code, stdout: Buffer.alloc(0), stderr };
  } finally {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGKILL');
  }
}

async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`deadline ${milliseconds} ms exceeded`)), milliseconds))]);
}

function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

async function waitForGone(check: () => boolean, milliseconds = 1_000): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while (check() && Date.now() < deadline) await pause(20);
  return check();
}

async function writeHookRecord(store: string, previousCommand: string): Promise<void> {
  await mkdir(store, { recursive: true });
  const record: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: 'test', fileExisted: true,
    previousStatusLine: '{}', installedStatusLine: '{}', afterHash: 'test', previousCommand, hookCommand: 'aiplanaudit statusline' };
  await writeFile(installRecordPath(store), JSON.stringify(record));
}

test('root help lists every current verb and writes nothing', async () => {
  await withFixture(async (home, claudeHome) => {
    const result = run(['--help'], home, claudeHome);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    for (const verb of ['statusline install', 'statusline remove', 'statusline', 'quota', 'rate', 'drift', 'prices', 'reconcile', 'scan', 'sources', 'report', 'receipt', 'export', 'import', 'version', 'doctor', 'help']) assert.match(result.stdout, new RegExp(`  ${verb}`));
    for (const variable of ['AIPLANAUDIT_FORCE_WASM=1', 'CODEX_HOME']) assert.match(result.stdout, new RegExp(variable));
    assert.match(result.stdout, /AIPLANAUDIT_TELEMETRY=off +saves telemetry as off when you run any command except statusline\n/);
    assert.match(result.stdout, /DO_NOT_TRACK=1 +stops update checks; saves telemetry as off when you run any command except statusline\n/);
    assert.equal(result.stdout.includes('AIPLANAUDIT_TEST_COPY_FAILURE'), false, 'the root help shows a switch made for tests');
    await assert.rejects(access(home));
  });
});

test('every verb structured help has required blocks and no side effects', async () => {
  await withFixture(async (home, claudeHome) => {
    for (const words of [['statusline', 'install'], ['statusline', 'remove'], ['statusline'], ['quota'], ['rate'], ['drift'], ['prices'], ['reconcile'], ['scan'], ['sources'], ['report'], ['receipt'], ['export'], ['import'], ['version'], ['doctor'], ['help']]) {
      const verb = words.join(' ');
      const result = run([...words, '--help'], home, claudeHome);
      assert.equal(result.status, 0, verb);
      for (const heading of ['Usage:', 'Flags:', 'Exit codes:', 'Source of truth:']) assert.ok(result.stdout.includes(heading), `${verb}: ${heading}`);
    }
    const manual = run(['help', 'sources'], home, claudeHome);
    assert.match(manual.stdout, /Notes:\n/);
    assert.match(manual.stdout, /Examples:\n/);
    await assert.rejects(access(home));
  });
});

test('manual help for every noun action matches its structured help', async () => {
  await withFixture((home, claudeHome) => {
    const actions = [
      ['telemetry', 'status'],
      ['telemetry', 'show'],
      ['telemetry', 'off'],
      ['telemetry', 'on'],
      ['statusline', 'install'],
      ['statusline', 'remove'],
    ];
    for (const words of actions) {
      const manual = run(['help', ...words], home, claudeHome);
      const structured = run([...words, '--help'], home, claudeHome);
      assert.equal(manual.status, 0, `${words.join(' ')}: ${manual.stderr}`);
      assert.equal(manual.stdout, structured.stdout, words.join(' '));
    }
  });
});

test('scan is idempotent and JSON stdout is one document', async () => {
  await withFixture((home, claudeHome) => {
    const first = run(['scan', '--json'], home, claudeHome);
    assert.equal(first.status, 0);
    const firstDocument = JSON.parse(first.stdout) as { schema: string; vendors: Array<{ vendor: string; recordsAdded?: number }> };
    assert.equal(firstDocument.schema, 'aiplanaudit.scan.v1');
    assert.equal(firstDocument.vendors[0]?.recordsAdded, 4);
    assert.equal(first.stdout.trim().includes('\n'), false);
    const second = run(['scan', '--json'], home, claudeHome);
    assert.equal((JSON.parse(second.stdout) as typeof firstDocument).vendors[0]?.recordsAdded, 0);
    assert.equal(second.stderr, '');
  });
});

test('sources is read-only and lists the opt-in price cross-check endpoints', async () => {
  await withFixture(async (home, claudeHome) => {
    const result = run(['sources', '--json'], home, claudeHome);
    assert.equal(result.status, 0);
    const document = JSON.parse(result.stdout) as { schema: string; networkSummary: string; networkEndpoints: string[]; neverRead: string[] };
    assert.equal(document.schema, 'aiplanaudit.sources.v1');
    assert.equal(document.networkSummary, "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them");
    assert.ok((document as unknown as { namedFiles: string[] }).namedFiles.includes('update-check.json records the check time and any newer version on your machine only, unless checks are off'));
    assert.deepEqual(document.networkEndpoints, [
      'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
      'https://models.dev/api.json',
      'https://aiplanaudit.app/api/v1/aggregate',
      'https://aiplanaudit.app/releases.json',
    ]);
    assert.deepEqual(document.neverRead, ['Codex auth.json, history.jsonl and config.toml', 'keychains', 'browser cookies', "other apps' data"]);
    await assert.rejects(access(home));
  });
});

test('report lists an unpriced model in table and JSON', async () => {
  await withFixture((home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const table = run(['report', '--by', 'model', '--no-scan'], home, claudeHome);
    assert.equal(table.status, 0);
    assert.match(table.stdout, /claude-unknown-synthetic.*-\s+-/);
    assert.match(table.stdout, /; costs exclude usage without a price/);
    const json = run(['report', '--by', 'model', '--json', '--no-scan'], home, claudeHome);
    const document = JSON.parse(json.stdout) as { schema: string; rows: Array<{ key: string; priced: boolean }> };
    assert.equal(document.schema, 'aiplanaudit.report.v1');
    assert.equal(document.rows.find((row) => row.key === 'claude-unknown-synthetic')?.priced, false);
  });
});

test('prices shows tiers and both cache-write rates on every priced row', async () => {
  await withFixture((home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const table = run(['prices', '--no-scan'], home, claudeHome);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /Tier.*Write 5m.*Write 1h/);
    const result = run(['prices', '--json', '--no-scan'], home, claudeHome);
    assert.equal(result.status, 0, result.stderr);
    const document = JSON.parse(result.stdout) as {
      schema: string;
      rows: Array<{ model: string; tier: string; priced: boolean; unitPrices: { cacheWrite5m: number | null; cacheWrite1h: number | null } | null }>;
    };
    assert.equal(document.schema, 'aiplanaudit.prices.v1');
    const priced = document.rows.find((row) => row.model === 'claude-sonnet-4-5' && row.tier === 'standard');
    assert.equal(priced?.priced, true);
    assert.equal(priced?.unitPrices?.cacheWrite5m, 3_750_000);
    assert.equal(priced?.unitPrices?.cacheWrite1h, 6_000_000);
  });
});

test('prices lists store models without a matching row as unpriced, never zero', async () => {
  await withFixture((home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const table = run(['prices', '--no-scan'], home, claudeHome);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /claude-unknown-synthetic.*-\s+-\s+-\s+-\s+-/);
    const document = JSON.parse(run(['prices', '--json', '--no-scan'], home, claudeHome).stdout) as {
      rows: Array<{ model: string; priced: boolean; recordCount?: number; unitPrices: unknown }>;
    };
    const unpriced = document.rows.find((row) => row.model === 'claude-unknown-synthetic');
    assert.equal(unpriced?.priced, false);
    assert.equal(unpriced?.recordCount, 1);
    assert.equal(unpriced?.unitPrices, null);
  });
});

test('prices has structured help, manual, reporting formats and usage errors', async () => {
  await withFixture(async (home, claudeHome) => {
    for (const args of [['prices', '--help'], ['help', 'prices']]) {
      const result = run(args, home, claudeHome);
      assert.equal(result.status, 0, result.stderr);
      for (const heading of ['Usage:', 'Flags:', 'Exit codes:', 'Source of truth:']) assert.match(result.stdout, new RegExp(heading));
    }
    await assert.rejects(access(home));
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const csv = run(['prices', '--csv', '--no-scan'], home, claudeHome);
    assert.equal(csv.status, 0, csv.stderr);
    assert.match(csv.stdout, /^model,tier,condition,priced/);
    const ndjson = run(['prices', '--ndjson', '--no-scan'], home, claudeHome);
    assert.equal(ndjson.status, 0, ndjson.stderr);
    for (const line of ndjson.stdout.trim().split('\n')) JSON.parse(line);
    const bad = run(['prices', '--unknown'], home, claudeHome);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
  });
});

test('prices check compares both synthetic source shapes and reports differences', async () => {
  await withFixture(async (home, claudeHome) => {
    await withPriceCheckServer({
      '/litellm': { body: {
        _fixture: { synthetic: true, mirrors: 'LiteLLM model price JSON shape assumed 2026-11-15' },
        'claude-sonnet-4-5': { input_cost_per_token: 0.000003, output_cost_per_token: 0.000016,
          cache_read_input_token_cost: 0.0000003, cache_creation_input_token_cost: 0.00000375 },
      } },
      '/models-dev': { body: {
        _fixture: { synthetic: true, mirrors: 'models.dev API JSON shape assumed 2026-11-15' },
        anthropic: { models: { 'claude-sonnet-4-5': { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
      } },
    }, async (baseUrl) => {
      const result = await runAsync(['prices', '--check', '--json', '--no-scan'], home, claudeHome,
        { AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: baseUrl });
      assert.equal(result.status, 0, result.stderr);
      const document = JSON.parse(result.stdout) as {
        schema: string;
        check?: { sources: Array<{ name: string; status: string }>; differences: Array<{ source: string; model: string; field: string }> };
      };
      assert.equal(document.schema, 'aiplanaudit.prices.v1');
      assert.deepEqual(document.check?.sources.map((source) => [source.name, source.status]), [['LiteLLM', 'ok'], ['models.dev', 'ok']]);
      assert.ok(document.check?.differences.some((item) => item.source === 'LiteLLM' && item.model === 'claude-sonnet-4-5' && item.field === 'output'));
    });
  });
});

test('prices check uses exit 3 for unreachable sources and exit 2 for unrecognised shapes', async () => {
  await withFixture(async (home, claudeHome) => {
    await withPriceCheckServer({
      '/litellm': { body: { 'claude-sonnet-4-5': { input_cost_per_token: 0.000003 } } },
      '/models-dev': { status: 503, body: { error: 'synthetic outage' } },
    }, async (baseUrl) => {
      const unreachable = await runAsync(['prices', '--check', '--json', '--no-scan'], home, claudeHome,
        { AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: baseUrl });
      assert.equal(unreachable.status, 3);
      assert.equal((JSON.parse(unreachable.stdout) as { check: { sources: Array<{ status: string }> } }).check.sources[1]?.status, 'unreachable');
    });
    await withPriceCheckServer({
      '/litellm': { body: [] },
      '/models-dev': { body: { anthropic: { models: { 'claude-sonnet-4-5': { cost: { input: 3 } } } } } },
    }, async (baseUrl) => {
      const shape = await runAsync(['prices', '--check', '--json', '--no-scan'], home, claudeHome,
        { AIPLANAUDIT_TEST_PRICE_CHECK_BASE_URL: baseUrl });
      assert.equal(shape.status, 2);
      assert.equal((JSON.parse(shape.stdout) as { check: { sources: Array<{ status: string }> } }).check.sources[0]?.status, 'shapeNotRecognised');
    });
  });
});

test('CSV and NDJSON keep coverage off stdout', async () => {
  await withFixture((home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const csv = run(['report', '--by', 'day', '--csv', '--no-scan'], home, claudeHome);
    assert.equal(csv.status, 0);
    assert.match(csv.stdout, /^key,inputTokens/);
    assert.match(csv.stderr, /unknown event types/);
    const ndjson = run(['report', '--by', 'day', '--ndjson', '--no-scan'], home, claudeHome);
    for (const line of ndjson.stdout.trim().split('\n')) JSON.parse(line);
    assert.match(ndjson.stderr, /unknown event types/);
  });
});

test('doctor and version report the migrated store without writing when absent', async () => {
  await withFixture(async (home, claudeHome) => {
    const before = run(['doctor', '--json'], home, claudeHome);
    assert.equal((JSON.parse(before.stdout) as { store: { exists: boolean } }).store.exists, false);
    await assert.rejects(access(home));
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const doctor = JSON.parse(run(['doctor', '--json'], home, claudeHome).stdout) as { store: { driver: string; schemaVersion: number } };
    assert.equal(doctor.store.driver, 'better-sqlite3');
    assert.equal(doctor.store.schemaVersion, 7);
    const version = JSON.parse(run(['version', '--json'], home, claudeHome).stdout) as { storeSchema: number };
    assert.equal(version.storeSchema, 7);
  });
});

test('every read path migrates a schema 2 store before opening it read-only', async () => {
  await withTempFolder(async (root) => {
    const seed = path.join(root, 'seed');
    const claudeHome = path.join(root, 'claude');
    const codexHome = path.join(root, 'codex');
    await Promise.all([mkdir(claudeHome), mkdir(codexHome)]);
    const created = await openStore({ storeOverride: seed });
    created.putReceipt({ id: 'r-schema-two', inputsHash: 'input', body: JSON.stringify({ schema: 'aiplanaudit.receipt.v1' }),
      createdAt: '2026-01-01T00:00:00.000Z' });
    created.database.exec('DROP TABLE quotaObservations');
    created.database.run("UPDATE meta SET value = '2' WHERE key = 'schemaVersion'");
    await created.close();
    const cases = [
      ['doctor'], ['doctor', '--json'],
      ...['', '--json', '--csv', '--ndjson'].map((format) => ['quota', '--no-scan', ...(format ? [format] : [])]),
      ...['', '--json', '--csv', '--ndjson'].map((format) => ['rate', '--no-scan', ...(format ? [format] : [])]),
      ...['', '--json', '--csv', '--ndjson'].map((format) => ['drift', '--no-scan', ...(format ? [format] : [])]),
      ...['', '--json', '--csv', '--ndjson'].map((format) => ['prices', '--no-scan', ...(format ? [format] : [])]),
      ['export', '--format', 'json'], ['receipt', 'r-schema-two', '--json'], ['sources', '--json'],
      ['report', '--by', 'day', '--no-scan'], ['version', '--json'],
    ];
    for (const [index, args] of cases.entries()) {
      const store = path.join(root, `store-${index}`);
      await cp(seed, store, { recursive: true });
      const result = run(args, store, claudeHome, codexHome);
      assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
      const opened = await openStore({ storeOverride: store, readonly: true });
      assert.equal(opened.schemaVersion, 7, args.join(' '));
      await opened.close();
    }
  });
});

test('schema 2 read migration reports lock and folder failures as one IO line', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const claudeHome = path.join(root, 'claude');
    const codexHome = path.join(root, 'codex');
    await Promise.all([mkdir(claudeHome), mkdir(codexHome)]);
    const store = await openStore({ storeOverride: storeFolder });
    store.database.exec('DROP TABLE quotaObservations');
    store.database.run("UPDATE meta SET value = '2' WHERE key = 'schemaVersion'");
    await store.close();
    const release = await acquireStoreLock(storeFolder);
    try {
      const locked = run(['doctor'], storeFolder, claudeHome, codexHome);
      assert.equal(locked.status, 3);
      assert.match(locked.stderr, /^aiplanaudit: store locked past 2000 ms timeout\n$/);
    } finally { await release(); }
    if (process.platform === 'win32') { assert.equal(process.platform, 'win32'); return; }
    await chmod(storeFolder, 0o555);
    try {
      const unwritable = run(['quota', '--no-scan'], storeFolder, claudeHome, codexHome);
      assert.equal(unwritable.status, 3);
      assert.equal(unwritable.stdout, '');
      assert.equal(unwritable.stderr.trim().split('\n').length, 1);
    } finally { await chmod(storeFolder, 0o755); }
  });
});

test('a newer store is refused before report or statusline can write', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const claudeHome = path.join(root, 'claude');
    const codexHome = path.join(root, 'codex');
    await Promise.all([mkdir(claudeHome), mkdir(codexHome)]);
    const store = await openStore({ storeOverride: storeFolder });
    store.database.run("UPDATE meta SET value = '8' WHERE key = 'schemaVersion'");
    await store.close();
    const report = run(['report', '--by', 'day', '--no-scan'], storeFolder, claudeHome, codexHome);
    assert.equal(report.status, 3);
    assert.equal(report.stdout, '');
    assert.match(report.stderr, /^aiplanaudit: \S[^\n]*\n$/);
    assert.doesNotMatch(report.stderr, /binary schema/);
    const database = await (await import('../../engine/src/store/database.js')).openDatabase({
      file: path.join(storeFolder, 'store.db'), readonly: true,
    });
    assert.equal(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM receipts')?.count, 0);
    await database.close();

    const childScript = path.join(root, 'chain.mjs');
    await writeFile(childScript, "process.stdout.write('CHAINED');process.exit(7);\n");
    await writeHookRecord(storeFolder, `"${process.execPath}" "${childScript}"`);
    const hook = spawnSync(process.execPath, [bin, 'statusline', '--store', storeFolder], {
      encoding: 'utf8', input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5 } } }),
      env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome,
        AIPLANAUDIT_HOME: storeFolder }),
    });
    assert.equal(hook.status, 7);
    assert.equal(hook.stdout, 'CHAINED');
    assert.equal((await readCaptureFailures(storeFolder)).storeUnreadable, 1);
  });
});

test('usage, operational and IO failures use exit codes 1, 2 and 3', async () => {
  await withFixture(async (home, claudeHome) => {
    assert.equal(run(['report', '--by', 'fortnight'], home, claudeHome).status, 1);
    assert.equal(run(['report', '--since', '7x'], home, claudeHome).status, 1);
    const codex = run(['scan', '--vendor', 'codex'], home, claudeHome);
    assert.equal(codex.status, 2);
    assert.equal(codex.stdout, '');
    assert.match(codex.stderr, /codex: no source folder found/);
    const badStore = path.join(path.dirname(home), 'store-file');
    await writeFile(badStore, 'not a folder');
    const unreadable = run(['report', '--store', badStore], home, claudeHome);
    assert.equal(unreadable.status, 3);
    assert.equal(unreadable.stdout, '');
    assert.match(unreadable.stderr, /^aiplanaudit:/);
  });
});

test('RT5: report --tree is not a flag: usage exit 1, unknown flag on stderr, nothing on stdout', async () => {
  await withFixture((home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const tree = run(['report', '--tree', '--no-scan'], home, claudeHome);
    assert.equal(tree.status, 1, `${tree.stdout}\n${tree.stderr}`);
    assert.match(tree.stderr, /unknown flag: --tree/);
    assert.equal(tree.stdout, '');
  });
});

test('bare version has no side effects', async () => {
  await withFixture(async (home, claudeHome) => {
    const manifest = JSON.parse(await readFile('packages/cli/package.json', 'utf8')) as { version: string };
    const result = run(['--version'], home, claudeHome);
    assert.equal(result.stdout, `${manifest.version}\n`);
    await assert.rejects(access(home));
    await mkdir(path.dirname(home), { recursive: true });
  });
});

test('receipts are stable and export formats parse without scanning', async () => {
  await withFixture((home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const first = JSON.parse(run(['report', '--by', 'day', '--json', '--no-scan'], home, claudeHome).stdout) as { receiptId: string };
    const second = JSON.parse(run(['report', '--by', 'day', '--json', '--no-scan'], home, claudeHome).stdout) as { receiptId: string };
    assert.equal(first.receiptId, second.receiptId);
    const stored = run(['receipt', first.receiptId, '--json'], home, claudeHome);
    assert.equal((JSON.parse(stored.stdout) as { id: string }).id, first.receiptId);
    const reproduced = run(['receipt', '--for', '--by', 'day', '--json', '--no-scan'], home, claudeHome);
    assert.equal((JSON.parse(reproduced.stdout) as { id: string }).id, first.receiptId);
    const pricedReport = JSON.parse(run(['report', '--model', 'claude-sonnet-4-5-20250929', '--json', '--no-scan'], home, claudeHome).stdout) as { receiptId: string };
    const markdown = run(['receipt', pricedReport.receiptId], home, claudeHome);
    assert.match(markdown.stdout, /Total: \$\d+\.\d{6} \(\d+ micro-USD\)/);
    const json = JSON.parse(run(['export', '--format', 'json'], home, claudeHome).stdout) as { schema: string; records: unknown[] };
    assert.equal(json.schema, 'aiplanaudit.export.v1');
    const ndjson = run(['export', '--all', '--format', 'ndjson'], home, claudeHome).stdout.trim().split('\n');
    assert.equal(ndjson.length, json.records.length);
    for (const line of ndjson) JSON.parse(line);
    assert.match(run(['export', '--format', 'csv'], home, claudeHome).stdout, /^id,vendor/);
    const html = run(['export', '--format', 'html'], home, claudeHome);
    assert.equal(html.status, 0);
    assert.equal(html.stderr, '');
    const embedded = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(html.stdout)?.[1];
    assert.equal((JSON.parse(embedded ?? '{}') as { schema?: string }).schema, 'aiplanaudit.report.v1');
  });
});

test('export refuses --output as an unknown flag and writes no file', async () => {
  await withFixture(async (home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const outputFolder = path.join(path.dirname(home), 'exports');
    await mkdir(outputFolder);
    for (const args of [['--output', path.join(outputFolder, 'x')], ['--format', 'html', '--output', path.join(outputFolder, 'x')]]) {
      const refused = run(['export', ...args], home, claudeHome);
      assert.equal(refused.status, 1, refused.stderr);
      assert.equal(refused.stdout, '');
      assert.equal(refused.stderr, 'aiplanaudit: unknown flag: --output\n');
      assert.deepEqual(await readdir(outputFolder), []);
    }
    assert.doesNotMatch(run(['export', '--help'], home, claudeHome).stdout, /--output/);
  });
});

test('fallback HTML export warns that memory can exceed the store size', async () => {
  await withFixture((home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const result = run(['export', '--format', 'html', '--no-scan'], home, claudeHome, undefined,
      { AIPLANAUDIT_FORCE_WASM: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, 'You can see the driver and why it was chosen with aiplanaudit doctor. The WASM SQLite fallback holds the whole store in memory. HTML export needs more memory than the store file size. If you want to try the prebuilt SQLite driver, unset AIPLANAUDIT_FORCE_WASM if it is set.\n');
    assert.match(result.stdout, /^<!doctype html>/);
  });
});

test('export exits cleanly when its reader closes stdout early', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    store.database.exec('BEGIN');
    try {
      for (let index = 0; index < 4_096; index += 1) store.insertRecord({
        id: `synthetic-row-${index}`, vendor: 'codex', machineId: store.machineId, accountId: null,
        sessionId: `synthetic-session-${index}`, parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard',
        inputTokens: index + 1, outputTokens: index, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
        reasoningTokens: 0, at: '2026-11-16T00:00:00.000Z', localDay: '2026-11-16', readerVersion: 'codex-1',
        sourceFile: 'synthetic-export-fixture', sourceOffset: index,
      });
      store.database.exec('COMMIT');
    } catch (error) {
      store.database.exec('ROLLBACK');
      throw error;
    } finally {
      await store.close();
    }

    for (const args of [
      ['export', '--format', 'json', '--no-scan'],
      ['export', '--format', 'html', '--full-session-ids'],
    ]) {
      const result = await closeExportPipe(args, storeFolder, root);
      assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
      assert.equal(result.stderr, '');
    }

    const inspected = await openStore({ storeOverride: storeFolder, readonly: true });
    assert.equal(inspected.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM receipts')?.count, 0);
    await inspected.close();
  });
});

test('C7: an HTML export whose reader closes early exits 0, adds nothing to stderr and ends promptly', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    store.database.exec('BEGIN');
    try {
      // Rows over 365 days, so the daily rows carry the export far past the spawn pipe's kernel buffer.
      for (let index = 0; index < 4_096; index += 1) {
        const day = new Date(Date.UTC(2026, 10, 16) - (index % 365) * 86_400_000).toISOString().slice(0, 10);
        store.insertRecord({
          id: `synthetic-row-${index}`, vendor: 'codex', machineId: store.machineId, accountId: null,
          sessionId: `synthetic-session-${index}`, parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard',
          inputTokens: index + 1, outputTokens: index, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
          reasoningTokens: 0, at: `${day}T00:00:00.000Z`, localDay: day, readerVersion: 'codex-1',
          sourceFile: 'synthetic-export-fixture', sourceOffset: index,
        });
      }
      store.database.exec('COMMIT');
    } catch (error) {
      store.database.exec('ROLLBACK');
      throw error;
    } finally {
      await store.close();
    }
    // The first-run notice marker, read by firstRunNoticeShown in the data folder that --store names, exists before both runs.
    await writeFile(path.join(storeFolder, '.first-run-notice'), 'shown\n');

    const args = ['export', '--format', 'html', '--no-scan'];
    const full = await readerRun(args, storeFolder, root, false);
    assert.equal(full.code, 0, full.stderr);
    assert.ok(full.stdout.length > 65_536, `the HTML export is ${full.stdout.length} bytes, not over 65,536`);
    const closed = await readerRun(args, storeFolder, root, true);
    assert.equal(closed.code, 0, `${args.join(' ')}: ${closed.stderr}`);
    assert.equal(closed.stderr, full.stderr);
  });
});

test('C7: report by week whose reader closes early exits 0, adds nothing to stderr and ends promptly', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const store = await openStore({ storeOverride: storeFolder });
    store.database.exec('BEGIN');
    try {
      for (let index = 0; index < 4_096; index += 1) {
        const day = new Date(Date.UTC(2026, 10, 16) - (index % 365) * 86_400_000).toISOString().slice(0, 10);
        store.insertRecord({
          id: `synthetic-row-${index}`, vendor: 'codex', machineId: store.machineId, accountId: null,
          sessionId: `synthetic-session-${index}`, parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard',
          inputTokens: index + 1, outputTokens: index, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
          reasoningTokens: 0, at: `${day}T00:00:00.000Z`, localDay: day, readerVersion: 'codex-1',
          sourceFile: 'synthetic-export-fixture', sourceOffset: index,
        });
      }
      store.database.exec('COMMIT');
    } catch (error) {
      store.database.exec('ROLLBACK');
      throw error;
    } finally {
      await store.close();
    }
    await writeFile(path.join(storeFolder, '.first-run-notice'), 'shown\n');

    const args = ['report', '--by', 'week'];
    const full = await readerRun(args, storeFolder, root, false);
    assert.equal(full.code, 0, full.stderr);
    assert.ok(full.stdout.length > 0);
    const closed = await readerRun(args, storeFolder, root, true);
    assert.equal(closed.code, 0, `${args.join(' ')}: ${closed.stderr}`);
    assert.equal(closed.stderr, full.stderr);
  });
});

test('import CLI is idempotent and pins usage operational IO and lock exits', async () => {
  await withFixture(async (home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const exportFile = path.join(path.dirname(home), 'all-export.data');
    await writeFile(exportFile, run(['export', '--all', '--format', 'json'], home, claudeHome).stdout);
    const secondStore = path.join(path.dirname(home), 'second-store');
    const first = run(['import', exportFile, '--store', secondStore, '--json'], home, claudeHome);
    assert.equal(first.status, 0);
    assert.equal(first.stderr, '');
    const firstDocument = JSON.parse(first.stdout) as { schema: string; receiptId: string; machines: Array<{ added: number; updated: number }> };
    assert.equal(firstDocument.schema, 'aiplanaudit.import.v1');
    assert.equal(firstDocument.machines[0]?.added, 4);
    const firstStore = await openStore({ storeOverride: secondStore, readonly: true });
    const digest = storeDigest(firstStore);
    await firstStore.close();
    const second = run(['import', exportFile, '--store', secondStore, '--json'], home, claudeHome);
    const secondDocument = JSON.parse(second.stdout) as typeof firstDocument;
    assert.equal(secondDocument.machines[0]?.added, 0);
    assert.equal(secondDocument.machines[0]?.updated, 0);
    assert.equal(secondDocument.receiptId, firstDocument.receiptId);
    const secondOpened = await openStore({ storeOverride: secondStore, readonly: true });
    assert.equal(storeDigest(secondOpened), digest);
    await secondOpened.close();
    const quiet = run(['import', exportFile, '--store', secondStore, '--quiet'], home, claudeHome);
    assert.match(quiet.stdout, /^import: .*\nreceipt r-/);

    const defaultExport = path.join(path.dirname(home), 'default-export.data');
    await writeFile(defaultExport, run(['export', '--format', 'json'], home, claudeHome).stdout);
    assert.equal(run(['import', defaultExport, '--store', secondStore], home, claudeHome).status, 2);
    assert.equal(run(['import'], home, claudeHome).status, 1);
    assert.equal(run(['import', exportFile, 'extra'], home, claudeHome).status, 1);
    assert.equal(run(['import', '--dry-run', exportFile], home, claudeHome).status, 1);
    assert.equal(run(['import', path.join(path.dirname(home), 'missing')], home, claudeHome).status, 3);
    const badDocument = JSON.parse(await readFile(exportFile, 'utf8')) as { records: Array<Record<string, unknown>> };
    if (badDocument.records[0]) badDocument.records[0].inputTokens = -1;
    const invalidInputs = [
      ['not-export', 'plain text'],
      ['unknown-schema', JSON.stringify({ schema: 'unknown', meta: {}, records: [] })],
      ['newer-schema', JSON.stringify({ schema: 'aiplanaudit.export.v1', meta: { schemaVersion: 999, machineId: 'machine' }, records: [] })],
      ['bad-value', JSON.stringify(badDocument)],
      ['truncated', '{"schema":"aiplanaudit.export.v1","meta":'],
    ] as const;
    for (const [name, content] of invalidInputs) {
      const invalid = path.join(path.dirname(home), name);
      await writeFile(invalid, content);
      assert.equal(run(['import', invalid, '--store', secondStore], home, claudeHome).status, 2, name);
    }
    const badStore = path.join(path.dirname(home), 'bad-import-store');
    await writeFile(badStore, 'not a folder');
    assert.equal(run(['import', exportFile, '--store', badStore], home, claudeHome).status, 3);

    const release = await acquireStoreLock(secondStore);
    try {
      const locked = run(['import', exportFile, '--store', secondStore], home, claudeHome);
      assert.equal(locked.status, 3);
      assert.match(locked.stderr, /locked past/);
    } finally { await release(); }
    const lockedAfter = await openStore({ storeOverride: secondStore, readonly: true });
    assert.equal(storeDigest(lockedAfter), digest);
    await lockedAfter.close();
  });
});

test('unknown coverage keeps Claude and Codex vendor facts apart', async () => {
  await withBothFixtures((home, claudeHome, codexHome) => {
    assert.equal(run(['scan'], home, claudeHome, codexHome).status, 0);
    const report = JSON.parse(run(['report', '--json', '--no-scan'], home, claudeHome, codexHome).stdout) as { coverage: { unknownEventTypes: number } };
    const doctor = JSON.parse(run(['doctor', '--json'], home, claudeHome, codexHome).stdout) as { vendors: Array<{ unknownEvents: number }> };
    assert.equal(report.coverage.unknownEventTypes, doctor.vendors.reduce((sum, vendor) => sum + vendor.unknownEvents, 0));
  });
});

test('report result survives a failed receipt write', async () => {
  await withFixture(async (home, claudeHome) => {
    assert.equal(run(['scan'], home, claudeHome).status, 0);
    const release = await acquireStoreLock(home);
    try {
      const report = run(['report', '--by', 'day', '--json', '--no-scan'], home, claudeHome);
      assert.equal(report.status, 0);
      assert.equal((JSON.parse(report.stdout) as { schema: string }).schema, 'aiplanaudit.report.v1');
      assert.match(report.stderr, /could not be stored/);
    } finally { await release(); }
  });
});

test('statusline without an install record is silent, stores no observation and counts the skip', async () => {
  await withTempFolder(async (root) => {
    const store = path.join(root, 'store');
    const claude = path.join(root, 'claude');
    await mkdir(claude, { recursive: true });
    const result = spawnSync(process.execPath, [bin, 'statusline', '--store', store], {
      encoding: 'utf8', input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10 } } }),
      env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude,
        CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: store }),
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.equal((await readCaptureFailures(store)).missingInstallRecord, 1);
    await assert.rejects(access(path.join(store, 'store.db')));
  });
});

test('statusline chains stdin and exit code while capture keeps no payload sentinels', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const claude = path.join(root, 'claude');
    await mkdir(claude, { recursive: true });
    await mkdir(storeFolder, { recursive: true });
    const childScript = path.join(root, 'child.mjs');
    await writeFile(childScript, "let value='';for await(const chunk of process.stdin)value+=chunk;process.stdout.write('CHAIN:'+Buffer.byteLength(value));process.exit(7);\n");
    const previousCommand = `"${process.execPath}" "${childScript}"`;
    const record: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: 'test', fileExisted: true,
      previousStatusLine: '{}', installedStatusLine: '{}', afterHash: 'test', previousCommand, hookCommand: 'aiplanaudit statusline' };
    await writeFile(installRecordPath(storeFolder), JSON.stringify(record));
    const seeded = await openStore({ storeOverride: storeFolder });
    await seeded.close();
    const sentinel = 'STATUSLINE_SENTINEL_NEVER_STORE';
    const payload = JSON.stringify({ session_id: sentinel, session_name: sentinel, prompt_id: sentinel, transcript_path: sentinel,
      cwd: sentinel, model: { id: sentinel }, workspace: { current_dir: sentinel, project_dir: sentinel, added_dirs: [sentinel],
        git_worktree: sentinel, repo: { host: sentinel, owner: sentinel, name: sentinel } }, cost: { total_cost_usd: sentinel },
      pr: { url: sentinel }, worktree: { path: sentinel }, agent: { name: sentinel },
      rate_limits: { five_hour: { used_percentage: 11.25, resets_at: 1_798_000_000 },
        seven_day: { used_percentage: 22.5 }, spend_limit: { used_percentage: 33.75, used_usd: sentinel, limit_usd: sentinel, period: sentinel } } });
    const result = spawnSync(process.execPath, [bin, 'statusline', '--store', storeFolder], {
      encoding: 'utf8', input: payload, env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude,
        CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: storeFolder }),
    });
    assert.equal(result.status, 7);
    assert.equal(result.stdout, `CHAIN:${Buffer.byteLength(payload)}`);
    assert.equal(result.stderr, '');
    const store = await openStore({ storeOverride: storeFolder, readonly: true });
    assert.equal(store.quotaObservations().length, 3);
    await store.close();
    const files = await readdir(storeFolder);
    const bytes = Buffer.concat(await Promise.all(files.map((file) => readFile(path.join(storeFolder, file)))));
    assert.equal(bytes.includes(Buffer.from(sentinel)), false);
  });
});

test('statusline ignores child stdin write errors at large payload boundaries', async () => {
  await withTempFolder(async (root) => {
    const claude = path.join(root, 'claude');
    const childScript = path.join(root, 'ignores-stdin.mjs');
    await mkdir(claude, { recursive: true });
    await writeFile(childScript, "process.stdout.write('IGNORES INPUT\\n');process.exit(9);\n");
    const previousCommand = `"${process.execPath}" "${childScript}"`;
    const alone = spawnSync(previousCommand, { shell: true, encoding: 'utf8' });
    assert.equal(alone.status, 9);
    assert.equal(alone.stderr, '');
    for (const size of [64 * 1024, 1024 * 1024]) {
      const store = path.join(root, `store-${size}`);
      await mkdir(store, { recursive: true });
      const record: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: 'test', fileExisted: true,
        previousStatusLine: '{}', installedStatusLine: '{}', afterHash: 'test', previousCommand, hookCommand: 'aiplanaudit statusline' };
      await writeFile(installRecordPath(store), JSON.stringify(record));
      const result = spawnSync(process.execPath, [bin, 'statusline', '--store', store], {
        encoding: 'utf8', input: exactPayload(size), env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root,
          CLAUDE_CONFIG_DIR: claude, CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: store }),
      });
      assert.equal(result.stdout, alone.stdout, `${size} byte stdout`);
      assert.equal(result.status, alone.status, `${size} byte exit code`);
      assert.equal(result.stderr, '', `${size} byte stderr`);
      const opened = await openStore({ storeOverride: store, readonly: true });
      assert.equal(opened.quotaObservations().length, 2, `${size} byte observations`);
      await opened.close();
    }
  });
});

test('statusline installs signal handlers before spawning the chained command', async () => {
  await withTempFolder(async (root) => {
    const store = path.join(root, 'store');
    const chainScript = path.join(root, 'chain.mjs');
    const probeScript = path.join(root, 'probe.mjs');
    await writeFile(chainScript, '');
    await writeHookRecord(store, `"${process.execPath}" "${chainScript}"`);
    await writeFile(probeScript, `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const originalSpawn = childProcess.spawn;
let listeners;
childProcess.spawn = (...args) => {
  listeners = {
    SIGTERM: process.listenerCount('SIGTERM'),
    SIGINT: process.listenerCount('SIGINT'),
    SIGHUP: process.listenerCount('SIGHUP'),
  };
  return originalSpawn(...args);
};
syncBuiltinESMExports();
try {
  const { runCli } = await import(${JSON.stringify(pathToFileURL(path.resolve('packages', 'cli', 'dist', 'main.js')).href)});
  const code = await runCli(['statusline', '--store', ${JSON.stringify(store)}]);
  process.stdout.write(JSON.stringify({ code, listeners }));
} finally {
  childProcess.spawn = originalSpawn;
  syncBuiltinESMExports();
}
`);
    const result = spawnSync(process.execPath, [probeScript], {
      encoding: 'utf8',
      env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: store }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const observed = JSON.parse(result.stdout) as { code: number; listeners: Record<NodeJS.Signals, number> };
    assert.equal(observed.code, 0);
    assert.deepEqual(observed.listeners, {
      SIGTERM: 1,
      SIGINT: 1,
      SIGHUP: process.platform === 'win32' ? 0 : 1,
    }, 'signal handlers must be installed before chained command spawn');
  });
});

test('statusline SIGTERM ends signal-resistant and ordinary chained process groups', async () => {
  if (process.platform === 'win32') { assert.equal(process.platform, 'win32'); return; }
  await withTempFolder(async (root) => {
    for (const resistant of [true, false]) {
      const store = path.join(root, resistant ? 'store-resistant' : 'store-ordinary');
      const claude = path.join(root, 'claude');
      const pidFile = path.join(root, resistant ? 'resistant.pid' : 'ordinary.pid');
      const chain = resistant
        ? `trap "" TERM; sleep 20 & echo "$$ $!" > ${JSON.stringify(pidFile)}; wait`
        : `sleep 20 & echo "$$ $!" > ${JSON.stringify(pidFile)}; wait; echo late`;
      await mkdir(claude, { recursive: true });
      await writeHookRecord(store, chain);
      const hook = spawn(process.execPath, [bin, 'statusline', '--store', store], { stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude,
          CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: store }) });
      const outcome = childOutcome(hook);
      let groupPid = 0;
      let sleepPid = 0;
      try {
        hook.stdin?.end('{}');
        await waitForPath(pidFile);
        const pids = (await readFile(pidFile, 'utf8')).trim().split(/\s+/).map(Number);
        groupPid = pids[0] ?? 0;
        sleepPid = pids[1] ?? 0;
        assert.ok(Number.isInteger(groupPid) && groupPid > 1 && Number.isInteger(sleepPid) && sleepPid > 1);
        hook.kill('SIGTERM');
        await within(outcome, 1_500);
        assert.equal(await waitForGone(() => groupAlive(groupPid)), false, chain);
        assert.equal(await waitForGone(() => processAlive(sleepPid)), false, chain);
      } finally {
        if (groupPid > 1 && groupAlive(groupPid)) { try { process.kill(-groupPid, 'SIGKILL'); } catch { /* already gone */ } }
        for (const pid of [sleepPid, groupPid]) if (pid > 1 && processAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
        if (hook.exitCode === null && hook.signalCode === null) hook.kill('SIGKILL');
        await within(outcome, 1_000).catch(() => undefined);
      }
    }
  });
});

test('statusline exits when chained output finishes while stdin remains open', async () => {
  if (process.platform === 'win32') { assert.equal(process.platform, 'win32'); return; }
  await withTempFolder(async (root) => {
    const store = path.join(root, 'store');
    const claude = path.join(root, 'claude');
    await mkdir(claude, { recursive: true });
    await writeHookRecord(store, 'printf ok');
    const hook = spawn(process.execPath, [bin, 'statusline', '--store', store], { stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude,
        CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: store }) });
    const outcome = childOutcome(hook);
    let stdout = '';
    hook.stdout?.setEncoding('utf8');
    hook.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    try {
      const ended = await within(outcome, 1_000);
      assert.equal(ended.code, 0);
      assert.equal(stdout, 'ok');
    } finally {
      hook.stdin?.destroy();
      if (hook.exitCode === null && hook.signalCode === null) hook.kill('SIGKILL');
      await within(outcome, 1_000).catch(() => undefined);
    }
  });
});

test('statusline SIGHUP ends the chained process group', async () => {
  if (process.platform === 'win32') { assert.equal(process.platform, 'win32'); return; }
  await withTempFolder(async (root) => {
    const store = path.join(root, 'store');
    const claude = path.join(root, 'claude');
    const pidFile = path.join(root, 'hup.pid');
    await mkdir(claude, { recursive: true });
    await writeHookRecord(store, `sleep 20 & echo "$$ $!" > ${JSON.stringify(pidFile)}; wait; echo late`);
    const hook = spawn(process.execPath, [bin, 'statusline', '--store', store], { stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude,
        CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: store }) });
    const outcome = childOutcome(hook);
    let groupPid = 0;
    let sleepPid = 0;
    try {
      hook.stdin?.end('{}');
      await waitForPath(pidFile);
      const pids = (await readFile(pidFile, 'utf8')).trim().split(/\s+/).map(Number);
      groupPid = pids[0] ?? 0;
      sleepPid = pids[1] ?? 0;
      hook.kill('SIGHUP');
      await within(outcome, 1_500);
      assert.equal(await waitForGone(() => groupAlive(groupPid)), false);
      assert.equal(await waitForGone(() => processAlive(sleepPid)), false);
    } finally {
      if (groupPid > 1 && groupAlive(groupPid)) { try { process.kill(-groupPid, 'SIGKILL'); } catch { /* already gone */ } }
      for (const pid of [sleepPid, groupPid]) if (pid > 1 && processAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
      if (hook.exitCode === null && hook.signalCode === null) hook.kill('SIGKILL');
      await within(outcome, 1_000).catch(() => undefined);
    }
  });
});

test('statusline rejects unknown flags before chaining', async () => {
  await withTempFolder(async (root) => {
    const store = path.join(root, 'store');
    const result = spawnSync(process.execPath, [bin, 'statusline', '--json'], { encoding: 'utf8',
      env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root,
        CODEX_HOME: path.join(root, 'codex'), AIPLANAUDIT_HOME: store }) });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /unknown flag/);
  });
});

test('statusline install needs yes and remove restores scratch settings byte for byte', async () => {
  await withTempFolder(async (root) => {
    const config = path.join(root, 'claude-config');
    const store = path.join(root, 'store');
    const codex = path.join(root, 'codex');
    const tempBin = path.join(root, 'bin');
    await Promise.all([mkdir(config), mkdir(codex), mkdir(tempBin)]);
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const child = path.join(root, 'previous.mjs');
    await writeFile(child, "for await(const chunk of process.stdin)process.stdout.write(chunk);process.exit(6);\n");
    const original = `{\r\n  "theme": "café",\r\n  "statusLine": { "type": "command", "command": ${JSON.stringify(`"${process.execPath}" "${child}"`)}, "padding": 2 }\r\n}`;
    await writeFile(target, original);
    const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
      AIPLANAUDIT_HOME: store, PATH: `${tempBin}${path.delimiter}${process.env.PATH ?? ''}` };
    if (process.platform === 'win32') {
      const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(refused.status, 2);
      assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'nativeWindows');
      assert.equal(await readFile(target, 'utf8'), original);
      return;
    }
    const shim = path.join(tempBin, 'aiplanaudit');
    await writeFile(shim, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(bin).href)};\n`);
    await chmod(shim, 0o755);
    const no = spawnSync(process.execPath, [bin, 'statusline', 'install'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(no.status, 1);
    assert.equal(await readFile(target, 'utf8'), original);
    await assert.rejects(access(installRecordPath(store)));
    const installed = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(installed.status, 0, installed.stderr);
    const settings = JSON.parse(await readFile(target, 'utf8')) as { statusLine: { command: string } };
    const payload = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12.5 }, seven_day: { used_percentage: 25 } } });
    const hook = spawnSync(settings.statusLine.command, { shell: true, encoding: 'utf8', input: payload, env });
    assert.equal(hook.status, 6);
    assert.equal(hook.stdout, payload);
    const opened = await openStore({ storeOverride: store, readonly: true });
    assert.equal(opened.quotaObservations().length, 2);
    await opened.close();
    const removed = spawnSync(process.execPath, [bin, 'statusline', 'remove', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('statusline install and remove use a safe resolved config folder symlink', async () => {
  await withTempFolder(async (root) => {
    const home = path.join(root, 'home');
    const managed = path.join(home, 'dotfiles', 'claude');
    const config = path.join(home, 'claude-link');
    const store = path.join(root, 'store');
    const tempBin = path.join(root, 'bin');
    const codex = path.join(root, 'codex');
    await Promise.all([mkdir(managed, { recursive: true }), mkdir(tempBin), mkdir(codex)]);
    const target = path.join(managed, 'settings.json');
    const original = Buffer.from('{\r\n  "theme": "managed"\r\n}\r\n');
    await writeFile(target, original);
    if (process.platform === 'win32') {
      const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: managed, CODEX_HOME: codex,
        AIPLANAUDIT_HOME: store, PATH: `${tempBin}${path.delimiter}${process.env.PATH ?? ''}` };
      const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(refused.status, 2);
      assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'nativeWindows');
      return;
    }
    await symlink(managed, config);
    assertSettingsPathInside(root, path.join(config, 'settings.json'));
    const shim = path.join(tempBin, 'aiplanaudit');
    await writeFile(shim, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(bin).href)};\n`);
    await chmod(shim, 0o755);
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
      AIPLANAUDIT_HOME: store, PATH: `${tempBin}${path.delimiter}${process.env.PATH ?? ''}` };
    const installed = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal((JSON.parse(installed.stdout) as { path: string }).path, path.join(await realpath(managed), 'settings.json'));
    const removed = spawnSync(process.execPath, [bin, 'statusline', 'remove', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(Buffer.compare(await readFile(target), original), 0);
  });
});

test('statusline install pins the resolved default store for later hook ticks', async () => {
  await withTempFolder(async (root) => {
    const config = path.join(root, 'claude-config');
    const home = path.join(root, 'home');
    const codex = path.join(root, 'codex');
    const tempBin = path.join(root, 'bin');
    await Promise.all([mkdir(config), mkdir(home), mkdir(codex), mkdir(tempBin)]);
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const child = path.join(root, 'previous.mjs');
    await writeFile(child, "process.stdout.write('PINNED');process.exit(5);\n");
    const original = JSON.stringify({ statusLine: { type: 'command', command: `"${process.execPath}" "${child}"` } });
    await writeFile(target, original);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, CODEX_HOME: codex,
      PATH: `${tempBin}${path.delimiter}${process.env.PATH ?? ''}` };
    delete env.AIPLANAUDIT_HOME;
    if (process.platform === 'win32') {
      const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(refused.status, 2);
      assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'nativeWindows');
      return;
    }
    const shim = path.join(tempBin, 'aiplanaudit');
    await writeFile(shim, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(bin).href)};\n`);
    await chmod(shim, 0o755);
    const installed = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(installed.status, 0, installed.stderr);
    const command = (JSON.parse(await readFile(target, 'utf8')) as { statusLine: { command: string } }).statusLine.command;
    const changedEnv = { ...env, AIPLANAUDIT_HOME: path.join(root, 'other-store') };
    const tick = spawnSync(command, { shell: true, encoding: 'utf8', input: '{}', env: changedEnv });
    assert.equal(tick.stdout, 'PINNED');
    assert.equal(tick.status, 5);
  });
});

test('read-only settings keep no-op consent and empty-remove exit codes without writes', async () => {
  await withTempFolder(async (root) => {
    const { env, target } = await statuslineSettingsFixture(root);
    if (process.platform === 'win32') {
      const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(refused.status, 2);
      assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'nativeWindows');
      return;
    }
    assert.equal(spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes'], { encoding: 'utf8', env: spawnEnv(env) }).status, 0);
    const installed = await readFile(target);
    await chmod(target, 0o444);
    const again = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(Buffer.compare(await readFile(target), installed), 0);
  });
  if (process.platform === 'win32') return;
  await withTempFolder(async (root) => {
    const { env, original, target } = await statuslineSettingsFixture(root);
    await chmod(target, 0o444);
    const noConsent = spawnSync(process.execPath, [bin, 'statusline', 'install'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(noConsent.status, 1, noConsent.stderr);
    assert.equal(Buffer.compare(await readFile(target), original), 0);
  });
  await withTempFolder(async (root) => {
    const { env, original, target } = await statuslineSettingsFixture(root);
    await chmod(target, 0o444);
    const removed = spawnSync(process.execPath, [bin, 'statusline', 'remove'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(Buffer.compare(await readFile(target), original), 0);
  });
});

test('an unconfirmed statusline install says nothing was written and how to proceed', async () => {
  if (process.platform === 'win32') return;
  await withTempFolder(async (root) => {
    const { env, original, store, target } = await statuslineSettingsFixture(root);
    const refused = spawnSync(process.execPath, [bin, 'statusline', 'install'], { encoding: 'utf8', env: spawnEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stderr, '');
    const lines = refused.stdout.trimEnd().split('\n');
    assert.match(lines[0] ?? '', /^Settings: /);
    assert.equal(lines.at(-1), 'Nothing was written. To make this change, run the same command with --yes.');
    assert.equal(lines.filter((line) => line.startsWith('Nothing was written')).length, 1);
    const json = spawnSync(process.execPath, [bin, 'statusline', 'install', '--json'], { encoding: 'utf8', env: spawnEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(json.status, 1, json.stderr);
    const document = JSON.parse(json.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(document), ['schema', 'action', 'path', 'before', 'after', 'findings']);
    assert.equal(document.schema, 'aiplanaudit.statusline-settings.v1');
    assert.equal(document.action, 'consentRequired');
    assert.deepEqual(document.findings, []);
    assert.equal(Buffer.compare(await readFile(target), original), 0);
    assert.deepEqual(await storeFiles(store), []);
    const nothing = spawnSync(process.execPath, [bin, 'statusline', 'remove'], { encoding: 'utf8', env: spawnEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(nothing.status, 0, nothing.stderr);
    assert.equal(nothing.stdout.trimEnd().split('\n').at(-1), 'Statusline: nothing');
    assert.equal(Buffer.compare(await readFile(target), original), 0);
  });
});

test('statusline install refuses a read-only settings file without store writes', async () => {
  await withTempFolder(async (root) => {
    const { env, original, store, target } = await statuslineSettingsFixture(root);
    await chmod(target, 0o444);
    if (process.platform === 'win32') {
      const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(refused.status, 2);
      assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'nativeWindows');
    } else {
      const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(refused.status, 3);
      assert.equal(refused.stdout, '');
      assert.equal(refused.stderr.trim().split('\n').length, 1);
      assert.match(refused.stderr, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      const json = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(json.status, 3);
      assert.equal((JSON.parse(json.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'settingsUnwritable');
    }
    assert.equal(Buffer.compare(await readFile(target), original), 0);
    assert.deepEqual(await storeFiles(store), []);
  });
});

test('statusline install reports a read-only settings folder refusal on stderr', async () => {
  await withTempFolder(async (root) => {
    const { config, env, original, store, target } = await statuslineSettingsFixture(root);
    await chmod(config, 0o555);
    try {
      if (process.platform === 'win32') {
        const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
        assert.equal(refused.status, 2);
        assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'nativeWindows');
      } else {
        const refused = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes'], { encoding: 'utf8', env: spawnEnv(env) });
        assert.equal(refused.status, 3);
        assert.equal(refused.stdout, '');
        assert.equal(refused.stderr.trim().split('\n').length, 1);
        assert.match(refused.stderr, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        const json = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
        assert.equal(json.status, 3);
        assert.equal((JSON.parse(json.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'settingsUnwritable');
      }
      assert.equal(Buffer.compare(await readFile(target), original), 0);
      assert.deepEqual(await storeFiles(store), []);
    } finally { await chmod(config, 0o755); }
  });
});

test('statusline remove refuses a read-only settings file and keeps its install record', async () => {
  await withTempFolder(async (root) => {
    const { env, store, target } = await statuslineSettingsFixture(root);
    if (process.platform === 'win32') {
      const refused = spawnSync(process.execPath, [bin, 'statusline', 'remove', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
      assert.equal(refused.status, 2);
      assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'nativeWindows');
      return;
    }
    const installed = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(installed.status, 0, installed.stderr);
    const installedBytes = await readFile(target);
    const filesBefore = await storeFiles(store);
    const recordBefore = await readFile(installRecordPath(store));
    await chmod(target, 0o444);
    const refused = spawnSync(process.execPath, [bin, 'statusline', 'remove'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(refused.status, 3);
    assert.equal(refused.stdout, '');
    assert.equal(refused.stderr.trim().split('\n').length, 1);
    assert.match(refused.stderr, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const json = spawnSync(process.execPath, [bin, 'statusline', 'remove', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(json.status, 3);
    assert.equal((JSON.parse(json.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'settingsUnwritable');
    assert.equal(Buffer.compare(await readFile(target), installedBytes), 0);
    assert.deepEqual(await storeFiles(store), filesBefore);
    assert.equal(Buffer.compare(await readFile(installRecordPath(store)), recordBefore), 0);
  });
});

// Runs the CLI on a pseudo-terminal, answers the consent question, and returns everything the terminal showed.
const ptyDriver = `
import os, pty, select, sys
answer, argv = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
out, answered = b"", False
while True:
    ready, _, _ = select.select([fd], [], [], 20)
    if not ready:
        break
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    if not answered and b"[y/N]" in out:
        os.write(fd, (answer + "\\n").encode())
        answered = True
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode("utf8", "replace"))
sys.exit(os.waitstatus_to_exitcode(status))
`;

function onTerminal(args: string[], answer: string, env: NodeJS.ProcessEnv): { status: number | null; screen: string } {
  const result = spawnSync('python3', ['-c', ptyDriver, answer, process.execPath, bin, ...args], { encoding: 'utf8', env, timeout: 60_000 });
  // eslint-disable-next-line no-control-regex
  return { status: result.status, screen: (result.stdout ?? '').replaceAll('\r', '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '') };
}

test('statusline install on a terminal shows the change before it asks, and only once', async (t) => {
  if (process.platform === 'win32') { t.skip('needs a POSIX pseudo-terminal'); return; }
  if (spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status !== 0) { t.skip('python3 with pty is not available'); return; }
  await withTempFolder(async (root) => {
    const { env, original, target } = await statuslineSettingsFixture(root);
    const question = 'Write this change? [y/N]';
    const no = onTerminal(['statusline', 'install'], 'n', env);
    assert.equal(no.status, 1, no.screen);
    const asked = no.screen.indexOf(question);
    assert.ok(asked > 0, no.screen);
    const beforeQuestion = no.screen.slice(0, asked);
    for (const prefix of ['Settings: ', 'Before: ', 'After: ', 'Claude Code hides most footer hints']) {
      assert.ok(beforeQuestion.includes(prefix), `${prefix} shown before the question:\n${no.screen}`);
    }
    const afterNo = no.screen.slice(asked + question.length).split('\n').map((line) => line.trim()).filter(Boolean);
    assert.deepEqual(afterNo, ['n', 'Nothing was written. To make this change, run the same command with --yes.'], no.screen);
    assert.equal(Buffer.compare(await readFile(target), original), 0);
    const yes = onTerminal(['statusline', 'install'], 'y', env);
    assert.equal(yes.status, 0, yes.screen);
    const askedYes = yes.screen.indexOf(question);
    assert.ok(yes.screen.slice(0, askedYes).includes('Settings: '), yes.screen);
    assert.equal(yes.screen.split('Settings: ').length, 2, `the change is shown once:\n${yes.screen}`);
    const afterYes = yes.screen.slice(askedYes + question.length).split('\n').map((line) => line.trim()).filter(Boolean);
    assert.deepEqual(afterYes, ['y', 'Statusline: installed'], yes.screen);
    assert.match(await readFile(target, 'utf8'), /"statusLine"/);
  });
});

// Runs the CLI with stdin and stderr on one pseudo-terminal (the screen) and stdout apart from it: on a second
// pseudo-terminal when `stdout` is 'terminal', else redirected to that file. Answers the question if it appears.
const splitPtyDriver = `
import json, os, pty, select, subprocess, sys, time, tty
answer, stdout_to, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
screen_master, screen = pty.openpty()
out_master = None
if stdout_to == "terminal":
    out_master, out = pty.openpty()
    tty.setraw(out)
else:
    out = os.open(stdout_to, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
child = subprocess.Popen(argv, stdin=screen, stdout=out, stderr=screen, start_new_session=True)
os.close(screen)
os.close(out)
masters = [m for m in (screen_master, out_master) if m is not None]
captured = {screen_master: b"", out_master: b""}
answered, waited, quiet_since = False, False, time.monotonic()
while masters:
    ready, _, _ = select.select(masters, [], [], 0.2)
    for fd in ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            masters.remove(fd)
            continue
        captured[fd] += chunk
        quiet_since = time.monotonic()
    if not answered and b"[y/N]" in captured[screen_master]:
        os.write(screen_master, (answer + "\\n").encode())
        answered = True
    if not ready and child.poll() is not None and time.monotonic() - quiet_since > 0.5:
        break
    if not ready and child.poll() is None and time.monotonic() - quiet_since > 8:
        waited = True
        child.kill()
status = child.wait()
sys.stdout.write(json.dumps({"status": status, "waited": waited, "answered": answered,
    "screen": captured[screen_master].decode("utf8", "replace"), "stdout": captured[out_master].decode("utf8", "replace")}))
`;

function onSplitTerminal(args: string[], answer: string, env: NodeJS.ProcessEnv, stdoutTo: 'terminal' | string): {
  status: number | null; waited: boolean; answered: boolean; screen: string; stdout: string;
} {
  const result = spawnSync('python3', ['-c', splitPtyDriver, answer, stdoutTo, process.execPath, bin, ...args], { encoding: 'utf8', env, timeout: 60_000 });
  const run = JSON.parse(result.stdout || '{}') as { status: number | null; waited: boolean; answered: boolean; screen: string; stdout: string };
  // eslint-disable-next-line no-control-regex
  return { ...run, screen: (run.screen ?? '').replaceAll('\r', '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '') };
}

const shown = (run: { screen: string; stdout: string }) => `screen:\n${run.screen}\nstdout:\n${run.stdout}`;

const changePrefixes = ['Settings: ', 'Before: ', 'After: ', 'Claude Code hides most footer hints'];

function assertChangeShownOnceBeforeQuestion(screen: string): void {
  const asked = screen.indexOf('Write this change? [y/N]');
  assert.ok(asked > 0, `the question is asked after something is shown:\n${screen}`);
  const beforeQuestion = screen.slice(0, asked);
  for (const prefix of changePrefixes) {
    assert.ok(beforeQuestion.includes(prefix), `${prefix} shown before the question:\n${screen}`);
    assert.equal(screen.split(prefix).length, 2, `${prefix} shown once:\n${screen}`);
  }
}

function assertOneDocument(stdout: string, action: string): Record<string, unknown> {
  assert.ok(stdout.startsWith('{') && stdout.endsWith('}\n') && stdout.indexOf('\n') === stdout.length - 1, `stdout is one JSON document:\n${stdout}`);
  const document = JSON.parse(stdout) as Record<string, unknown>;
  assert.deepEqual(Object.keys(document), ['schema', 'action', 'path', 'before', 'after', 'findings']);
  assert.equal(document.schema, 'aiplanaudit.statusline-settings.v1');
  assert.equal(document.action, action);
  assert.deepEqual(document.findings, []);
  return document;
}

function canDriveTerminal(t: { skip: (message: string) => void }): boolean {
  if (process.platform === 'win32') { t.skip('needs a POSIX pseudo-terminal'); return false; }
  if (spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status !== 0) { t.skip('python3 with pty is not available'); return false; }
  return true;
}

test('statusline install --json on a terminal answered n shows the change before it asks, and stdout is one document', async (t) => {
  if (!canDriveTerminal(t)) return;
  await withTempFolder(async (root) => {
    const { env, original, store, target } = await statuslineSettingsFixture(root);
    const no = onSplitTerminal(['statusline', 'install', '--json'], 'n', env, 'terminal');
    assert.equal(no.status, 1, shown(no));
    assertChangeShownOnceBeforeQuestion(no.screen);
    assert.ok(!no.screen.includes('"schema"'), `the document is not on the screen:\n${no.screen}`);
    const document = assertOneDocument(no.stdout, 'consentRequired');
    assert.equal(document.path, target);
    assert.equal(Buffer.compare(await readFile(target), original), 0);
    assert.deepEqual(await storeFiles(store), []);
  });
});

test('statusline install --json on a terminal answered y shows the change once before it asks, and stdout is one document', async (t) => {
  if (!canDriveTerminal(t)) return;
  await withTempFolder(async (root) => {
    const { env, target } = await statuslineSettingsFixture(root);
    const yes = onSplitTerminal(['statusline', 'install', '--json'], 'y', env, 'terminal');
    assert.equal(yes.status, 0, shown(yes));
    assertChangeShownOnceBeforeQuestion(yes.screen);
    assert.ok(!yes.screen.includes('Statusline: installed'), yes.screen);
    assertOneDocument(yes.stdout, 'installed');
    assert.match(await readFile(target, 'utf8'), /"statusLine"/);
  });
});

test('statusline install --json with stdout redirected asks on the terminal and the file holds only the document', async (t) => {
  if (!canDriveTerminal(t)) return;
  await withTempFolder(async (root) => {
    const { env, original, target } = await statuslineSettingsFixture(root);
    const file = path.join(root, 'out.json');
    const no = onSplitTerminal(['statusline', 'install', '--json'], 'n', env, file);
    assert.equal(no.waited, false, `the command waited on a blank screen:\n${shown(no)}`);
    assert.equal(no.status, 1, shown(no));
    assertChangeShownOnceBeforeQuestion(no.screen);
    assertOneDocument(await readFile(file, 'utf8'), 'consentRequired');
    assert.equal(Buffer.compare(await readFile(target), original), 0);
    const yes = onSplitTerminal(['statusline', 'install', '--json'], 'y', env, file);
    assert.equal(yes.waited, false, yes.screen);
    assert.equal(yes.status, 0, shown(yes));
    assertChangeShownOnceBeforeQuestion(yes.screen);
    assertOneDocument(await readFile(file, 'utf8'), 'installed');
  });
});

test('statusline install --json --yes on a terminal and --json without one print the one document and ask nothing', async (t) => {
  if (!canDriveTerminal(t)) return;
  await withTempFolder(async (root) => {
    const { env, original, target } = await statuslineSettingsFixture(root);
    const piped = spawnSync(process.execPath, [bin, 'statusline', 'install', '--json'], { encoding: 'utf8', env: spawnEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(piped.status, 1, piped.stderr);
    assert.equal(piped.stderr, '');
    const refused = assertOneDocument(piped.stdout, 'consentRequired');
    assert.equal(Buffer.compare(await readFile(target), original), 0);
    const yes = onSplitTerminal(['statusline', 'install', '--json', '--yes'], 'n', env, 'terminal');
    assert.equal(yes.status, 0, yes.screen);
    assert.equal(yes.answered, false, yes.screen);
    assert.equal(yes.screen, '');
    const installed = assertOneDocument(yes.stdout, 'installed');
    assert.deepEqual({ ...installed, action: 'consentRequired' }, refused);
  });
});

test('statusline install shows where a linked settings file is written', async () => {
  if (process.platform === 'win32') return;
  await withTempFolder(async (root) => {
    const { env, store, target } = await statuslineSettingsFixture(root);
    const dotfiles = path.join(root, 'dotfiles');
    const real = path.join(dotfiles, 'settings.json');
    await mkdir(dotfiles);
    await chmod(dotfiles, 0o755);
    await writeFile(real, '{\n  "theme": "linked"\n}\n');
    await unlink(target);
    await symlink(real, target);
    const refused = spawnSync(process.execPath, [bin, 'statusline', 'install'], { encoding: 'utf8', env: spawnEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout.split('\n')[0], `Settings: ${target} -> ${await realpath(real)}`);
    const installed = spawnSync(process.execPath, [bin, 'statusline', 'install', '--yes'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(installed.stdout.split('\n')[0], `Settings: ${target} -> ${await realpath(real)}`);
    const json = spawnSync(process.execPath, [bin, 'statusline', 'remove', '--json'], { encoding: 'utf8', env: spawnEnv(env) });
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(Object.keys(JSON.parse(json.stdout) as object), ['schema', 'action', 'path', 'before', 'after', 'findings']);
    assert.equal(await readlink(target), real);
    assert.equal(await readFile(real, 'utf8'), '{\n  "theme": "linked"\n}\n');
    assert.deepEqual((await storeFiles(store)).filter((file) => file.startsWith('statusline-install')), []);
  });
});

test('statusline text shows the no-attributes note with the change, and a refusal on its own', () => {
  const formatStatuslineSettings = formatSettings as (result: Parameters<typeof formatSettings>[0], options?: { changeShown?: boolean }) => string;
  const note = { kind: 'settingsAttributesNotKept',
    message: 'On this system the settings file\'s extended attributes and access-control entries, if it has any, cannot be kept.' };
  const base = { schema: 'aiplanaudit.statusline-settings.v1' as const, path: '/h/.claude/settings.json', before: null, after: '"statusLine": {}' };
  assert.deepEqual(formatStatuslineSettings({ ...base, action: 'consentRequired', findings: [note] }).split('\n').slice(-2),
    [note.message, 'Nothing was written. To make this change, run the same command with --yes.']);
  assert.equal(formatStatuslineSettings({ ...base, action: 'installed', findings: [note] }).split('\n').at(-1), note.message);
  assert.deepEqual(formatStatuslineSettings({ ...base, action: 'installed', findings: [note] }, { changeShown: true }).split('\n'),
    [note.message, 'Statusline: installed']);
  assert.equal(formatStatuslineSettings({ schema: base.schema, action: 'refused', findings: [{ kind: 'settingsAttributes', message: 'm' }] }),
    'settingsAttributes: m');
});
