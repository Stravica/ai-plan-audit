// Telemetry sending through the real entry point, with the switch on (part 2 of the 0.1.0 release round).
// Every child runs through spawnEnv, so the network guard is loaded and telemetry goes to a loopback server
// this file starts; children are spawned without blocking, so each server answers while the child waits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const claudeFixture = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home');
const codexFixture = path.resolve('packages', 'engine', 'src', 'readers', 'codex', 'fixtures', '0.166.0', 'home');
const fetchStub = path.resolve('packages', 'cli', 'test', 'fetch-stub.mjs');
const noticeFirstLine = 'AI Plan Audit reads local usage files written by supported coding tools.';
const fieldKeys = ['calendarDay', 'cliVersion', 'daysHistoryHeld', 'installId', 'models', 'osFamily', 'quotaExchangeRateBuckets', 'schema', 'vendorsPresent'];
const budgetMs = 2_000;
const marginMs = 3_000;

// UTC calendar days relative to today, so no test here depends on the date it runs.
const utcDay = (daysBefore: number): string => new Date(Date.now() - daysBefore * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

interface Sink {
  url: string;
  bodies: string[];
  arrivals: number[];
  connections: () => number;
  setAnswer: (answer: number | 'silent') => void;
  close: () => Promise<void>;
}

async function startSink(initial: number | 'silent' = 202): Promise<Sink> {
  let answer = initial;
  let connections = 0;
  const bodies: string[] = [];
  const arrivals: number[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      arrivals.push(performance.now());
      if (answer === 'silent') return;
      response.writeHead(answer);
      response.end();
    });
  });
  server.on('connection', (socket: Socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bodies,
    arrivals,
    connections: () => connections,
    setAnswer: (next) => { answer = next; },
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}

// A loopback port with nothing listening: a connection to it is refused.
async function refusedUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return `http://127.0.0.1:${port}`;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  // performance.now() when the last stdout byte arrived, and when the child closed.
  lastOutputAt: number;
  closedAt: number;
}

async function makeHome(root: string, name: string): Promise<string> {
  const home = path.join(root, name);
  await mkdir(home, { recursive: true });
  await cp(claudeFixture, path.join(home, 'claude'), { recursive: true });
  await cp(codexFixture, path.join(home, 'codex'), { recursive: true });
  return home;
}

function homeEnvironment(home: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, 'xdg-config'), XDG_DATA_HOME: path.join(home, 'xdg-data'),
    XDG_STATE_HOME: path.join(home, 'xdg-state'), XDG_CACHE_HOME: path.join(home, 'xdg-cache'),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'),
    CURSOR_CONFIG_DIR: path.join(home, 'cursor'), AIPLANAUDIT_HOME: path.join(home, 'store') };
  delete environment.DO_NOT_TRACK;
  delete environment.AIPLANAUDIT_TELEMETRY;
  return environment;
}

function run(args: string[], home: string, sinkUrl: string, extra: NodeJS.ProcessEnv = {}, input?: string): Promise<RunResult> {
  const child = spawn(process.execPath, [bin, ...args], {
    env: spawnEnv({ ...homeEnvironment(home), AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: sinkUrl, ...extra }),
  });
  let stdout = '';
  let stderr = '';
  let lastOutputAt = performance.now();
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; lastOutputAt = performance.now(); });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.stdin.end(input ?? '');
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr, lastOutputAt, closedAt: performance.now() }));
  });
}

// What `telemetry show --json` prints, as a list of documents whether it prints one document or a list.
function shownDocuments(stdout: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(stdout) as unknown;
  return (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
}

const queueFile = (home: string): string => path.join(home, 'store', 'telemetry-queue.json');

async function queuedDays(home: string): Promise<string[]> {
  try {
    const queue = JSON.parse(await readFile(queueFile(home), 'utf8')) as { snapshots: Array<{ calendarDay: string }> };
    return queue.snapshots.map((snapshot) => snapshot.calendarDay);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

// Shows the first-run notice through a first scan, which never sends.
async function showNotice(home: string, sink: Sink): Promise<void> {
  const first = await run(['scan', '--json'], home, sink.url);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stderr.includes(noticeFirstLine), 'the first scan did not show the first-run notice');
}

// Rewrites the queue so it holds exactly the given kept days, each with a payload the CLI built for this home.
async function seedQueue(home: string, sink: Sink, days: string[]): Promise<void> {
  const status = await run(['telemetry', 'status', '--json'], home, sink.url);
  assert.equal(status.status, 0, status.stderr);
  const seeded = JSON.parse(await readFile(queueFile(home), 'utf8')) as { schema: string; snapshots: Array<{ calendarDay: string; payload: Record<string, unknown> }> };
  const payload = seeded.snapshots[0]?.payload;
  assert.ok(payload, 'telemetry status queued no snapshot to seed from');
  await writeFile(queueFile(home), `${JSON.stringify({ ...seeded, snapshots: days.map((calendarDay) => ({ calendarDay, payload: { ...payload, calendarDay } })) })}\n`);
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

test('T1: with the choice on and the notice shown earlier, an ordinary verb sends one snapshot after its output with the nine keys, once per UTC day', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const home = await makeHome(root, 'home');
      await showNotice(home, sink);
      const shown = await run(['telemetry', 'show', '--json'], home, sink.url);
      assert.equal(shown.status, 0, shown.stderr);
      const shownKeys = Object.keys(shownDocuments(shown.stdout)[0] ?? {}).sort();
      assert.deepEqual(shownKeys, fieldKeys);
      const report = await run(['report', '--json', '--no-scan'], home, sink.url);
      assert.equal(report.status, 0, report.stderr);
      await settle();
      assert.equal(sink.bodies.length, 1, `the ordinary verb made ${sink.bodies.length} telemetry requests, expected 1`);
      assert.ok((sink.arrivals[0] ?? 0) >= report.lastOutputAt, 'the snapshot arrived before the command output');
      const body = JSON.parse(sink.bodies[0] ?? '{}') as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), shownKeys);
      assert.equal(body.calendarDay, utcDay(0));
      const again = await run(['quota', '--json', '--no-scan'], home, sink.url);
      assert.equal(again.status, 0, again.stderr);
      await settle();
      assert.equal(sink.bodies.length, 1, 'a second ordinary verb the same UTC day started another send run');
    } finally { await sink.close(); }
  });
});

test('T1 backlog: one send run posts each kept day and today, oldest first, then nothing more that UTC day', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const home = await makeHome(root, 'home');
      await showNotice(home, sink);
      const kept = [utcDay(3), utcDay(2), utcDay(1)];
      await seedQueue(home, sink, kept);
      const shown = await run(['telemetry', 'show', '--json'], home, sink.url);
      const shownKeys = Object.keys(shownDocuments(shown.stdout)[0] ?? {}).sort();
      const report = await run(['report', '--json', '--no-scan'], home, sink.url);
      assert.equal(report.status, 0, report.stderr);
      await settle();
      const days = sink.bodies.map((body) => (JSON.parse(body) as { calendarDay: string }).calendarDay);
      assert.deepEqual(days, [...kept, utcDay(0)], 'the send run did not post each kept day and today, oldest first');
      for (const body of sink.bodies) assert.deepEqual(Object.keys(JSON.parse(body) as object).sort(), shownKeys);
      const again = await run(['quota', '--json', '--no-scan'], home, sink.url);
      assert.equal(again.status, 0, again.stderr);
      await settle();
      assert.equal(sink.bodies.length, 4, 'a second ordinary verb the same UTC day posted again');
    } finally { await sink.close(); }
  });
});

// The ordinary verbs: every verb parser.ts runs as a command except telemetry and statusline (isOrdinaryTelemetryCommand),
// read from the registry in packages/cli/src/registry.ts. A verb that fails on its arguments is still an ordinary run.
const ordinaryRuns: string[][] = [
  ['scan', '--json'], ['sources', '--json'], ['report', '--json', '--no-scan'], ['quota', '--json', '--no-scan'],
  ['rate', '--json', '--no-scan'], ['drift', '--json', '--no-scan'], ['prices', '--json', '--no-scan'],
  ['reconcile', '--ccusage', path.resolve('packages', 'engine', 'src', 'reconcile', 'fixtures', 'ccusage-20.0.50', 'unknown-claude.json'), '--json', '--no-scan'],
  ['receipt', 'r-000000000000000000000000', '--json'], ['export', '--format', 'json'], ['import', 'missing-export.json', '--json'],
  ['cursor', 'import', 'missing-usage.csv', '--json'], ['update', '--json'], ['version', '--json'], ['version', '--check', '--json'],
  ['doctor', '--json'], ['help'], ['statusline', 'install', '--yes'], ['statusline', 'remove', '--yes'],
];
const telemetryActions: string[][] = [['telemetry'], ['telemetry', 'status'], ['telemetry', 'show'], ['telemetry', 'status', '--json'], ['telemetry', 'show', '--json'], ['telemetry', 'off'], ['telemetry', 'on']];

test('T2: telemetry off, DO_NOT_TRACK=1 and AIPLANAUDIT_TELEMETRY=off send zero requests from every ordinary verb and every telemetry action', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      for (const [name, environment, storedOff] of [
        ['stored-off', {}, true], ['do-not-track', { DO_NOT_TRACK: '1' }, false],
        ['telemetry-off', { AIPLANAUDIT_TELEMETRY: 'off' }, false], ['telemetry-off-upper', { AIPLANAUDIT_TELEMETRY: 'OFF' }, false],
      ] as const) {
        const home = await makeHome(root, name);
        await showNotice(home, sink);
        await seedQueue(home, sink, [utcDay(1)]);
        if (storedOff) assert.equal((await run(['telemetry', 'off'], home, sink.url)).status, 0);
        // telemetry on last: under the stored choice it turns the choice back on.
        const actions = storedOff ? telemetryActions.filter((words) => words.join(' ') !== 'telemetry off') : telemetryActions;
        for (const words of [...ordinaryRuns, ...actions]) {
          await run(words, home, sink.url, environment);
          await settle();
          assert.equal(sink.bodies.length, 0, `${name}: ${words.join(' ')} sent telemetry`);
        }
      }
    } finally { await sink.close(); }
  });
});

test('T2.1: DO_NOT_TRACK other than empty, 0 or false, and AIPLANAUDIT_TELEMETRY off, 0, false, no or any unrecognised value, stop sending', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const optOuts: Array<[string, NodeJS.ProcessEnv]> = [
        ['dnt-true', { DO_NOT_TRACK: 'true' }], ['dnt-yes', { DO_NOT_TRACK: 'YES' }], ['dnt-2', { DO_NOT_TRACK: '2' }],
        ['apa-0', { AIPLANAUDIT_TELEMETRY: '0' }], ['apa-false', { AIPLANAUDIT_TELEMETRY: 'False' }],
        ['apa-no', { AIPLANAUDIT_TELEMETRY: 'no' }], ['apa-unrecognised', { AIPLANAUDIT_TELEMETRY: 'banana' }],
      ];
      for (const [name, environment] of optOuts) {
        const home = await makeHome(root, name);
        await showNotice(home, sink);
        const status = await run(['telemetry', 'status', '--json'], home, sink.url, environment);
        assert.equal(status.status, 0, status.stderr);
        assert.equal((JSON.parse(status.stdout) as { effective: string }).effective, 'off', `${name}: status effective`);
        const report = await run(['report', '--json', '--no-scan'], home, sink.url, environment);
        assert.equal(report.status, 0, report.stderr);
        await settle();
        assert.equal(sink.bodies.length, 0, `${name}: an ordinary verb sent telemetry`);
      }
      const unrecognised = await makeHome(root, 'unrecognised-text');
      const text = await run(['telemetry', 'status'], unrecognised, sink.url, { AIPLANAUDIT_TELEMETRY: 'banana' });
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /AIPLANAUDIT_TELEMETRY/, 'telemetry status did not name the unrecognised AIPLANAUDIT_TELEMETRY value');
      for (const [name, environment] of [
        ['dnt-empty', { DO_NOT_TRACK: '' }], ['dnt-0', { DO_NOT_TRACK: '0' }], ['dnt-false', { DO_NOT_TRACK: 'FALSE' }],
        ['apa-on', { AIPLANAUDIT_TELEMETRY: 'on' }], ['apa-1', { AIPLANAUDIT_TELEMETRY: '1' }],
        ['apa-true', { AIPLANAUDIT_TELEMETRY: 'true' }], ['apa-yes', { AIPLANAUDIT_TELEMETRY: 'Yes' }],
      ] as const) {
        const home = await makeHome(root, `not-${name}`);
        const status = await run(['telemetry', 'status', '--json'], home, sink.url, environment);
        assert.equal(status.status, 0, status.stderr);
        assert.equal((JSON.parse(status.stdout) as { effective: string }).effective, 'on', `${name} is not an opt-out, but status reads off`);
      }
    } finally { await sink.close(); }
  });
});

test('T3: a first run that shows the notice sends nothing in that run; the next run sends', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const home = await makeHome(root, 'home');
      const first = await run(['report', '--json'], home, sink.url);
      assert.equal(first.status, 0, first.stderr);
      assert.ok(first.stderr.includes(noticeFirstLine), 'the first run did not show the notice');
      await settle();
      assert.equal(sink.bodies.length, 0, 'the run that showed the notice sent telemetry');
      const next = await run(['report', '--json', '--no-scan'], home, sink.url);
      assert.equal(next.status, 0, next.stderr);
      await settle();
      assert.equal(sink.bodies.length, 1, `the next run made ${sink.bodies.length} telemetry requests, expected 1`);
    } finally { await sink.close(); }
  });
});

test('T4: against a silent service, report writes the same stdout and exit code and ends within the 2 s budget plus a 3 s margin', async () => {
  await withTempFolder(async (root) => {
    const answering = await startSink(202);
    const silent = await startSink('silent');
    try {
      // One home, scanned with the notice shown, then copied: both runs read the same store and ids.
      const answeringHome = await makeHome(root, 'answering');
      await showNotice(answeringHome, answering);
      const silentHome = path.join(root, 'silent');
      await cp(answeringHome, silentHome, { recursive: true });
      const answered = await run(['report', '--by', 'model', '--json', '--no-scan'], answeringHome, answering.url);
      const waited = await run(['report', '--by', 'model', '--json', '--no-scan'], silentHome, silent.url);
      await settle();
      assert.equal(answering.bodies.length, 1, 'the send run never reached the answering service');
      assert.equal(silent.connections() >= 1 && silent.bodies.length === 1, true, 'the send run never reached the silent service');
      assert.equal(waited.status, answered.status);
      // The generation time is the one field two runs of one report differ in.
      const withoutTime = (stdout: string): string => stdout.replace(/"generatedAt":"[^"]+"/g, '"generatedAt":"t"');
      assert.equal(withoutTime(waited.stdout), withoutTime(answered.stdout));
      const tail = waited.closedAt - waited.lastOutputAt;
      assert.ok(tail < budgetMs + marginMs, `the process ended ${Math.round(tail)} ms after its output against a silent service`);
    } finally {
      await answering.close();
      await silent.close();
    }
  });
});

test('T5: telemetry status, show, on and bare telemetry send zero requests whatever the queue holds', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const home = await makeHome(root, 'home');
      await showNotice(home, sink);
      await seedQueue(home, sink, [utcDay(3), utcDay(2), utcDay(1)]);
      for (const words of [['telemetry', 'status'], ['telemetry', 'status', '--json'], ['telemetry', 'show'], ['telemetry', 'show', '--json'], ['telemetry', 'on'], ['telemetry'], ['telemetry', '--json']]) {
        const result = await run(words, home, sink.url);
        assert.equal(result.status, 0, `${words.join(' ')}: ${result.stderr}`);
        await settle();
        assert.equal(sink.bodies.length, 0, `${words.join(' ')} sent telemetry`);
      }
      assert.deepEqual((await queuedDays(home)).slice(0, 3), [utcDay(3), utcDay(2), utcDay(1)]);
    } finally { await sink.close(); }
  });
});

test('T5.1: the statusline hook verb sends zero requests, whatever the queue holds and whatever the choice', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5 } } });
      for (const choice of ['on', 'off']) {
        const home = await makeHome(root, `choice-${choice}`);
        await showNotice(home, sink);
        await seedQueue(home, sink, [utcDay(2), utcDay(1)]);
        assert.equal((await run(['telemetry', choice], home, sink.url)).status, 0);
        for (let tick = 0; tick < 2; tick += 1) {
          await run(['statusline'], home, sink.url, {}, input);
          await settle();
          assert.equal(sink.bodies.length, 0, `statusline sent telemetry with the choice ${choice}`);
        }
      }
    } finally { await sink.close(); }
  });
});

test('T13: telemetry show --json prints, in order and byte for byte, every body the next send run posts', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const home = await makeHome(root, 'home');
      await showNotice(home, sink);
      await seedQueue(home, sink, [utcDay(3), utcDay(2), utcDay(1)]);
      const shown = await run(['telemetry', 'show', '--json'], home, sink.url);
      assert.equal(shown.status, 0, shown.stderr);
      const documents = shownDocuments(shown.stdout).map((document) => JSON.stringify(document));
      const report = await run(['report', '--json', '--no-scan'], home, sink.url);
      assert.equal(report.status, 0, report.stderr);
      await settle();
      assert.equal(documents.length, sink.bodies.length, `telemetry show printed ${documents.length} documents; the send run posted ${sink.bodies.length}`);
      assert.deepEqual(documents, sink.bodies);
    } finally { await sink.close(); }
  });
});

test('T13: telemetry show builds today in UTC in every time zone', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      // The two zones the ruling names, and two at the ends of the offset range, so at any UTC hour some zone's
      // local date differs from the UTC date.
      for (const zone of ['Asia/Tokyo', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
        const home = await makeHome(root, zone.replace('/', '-'));
        const shown = await run(['telemetry', 'show', '--json'], home, sink.url, { TZ: zone });
        assert.equal(shown.status, 0, shown.stderr);
        const days = shownDocuments(shown.stdout).map((document) => document.calendarDay);
        assert.equal(days.at(-1), utcDay(0), `${zone}: telemetry show built ${String(days.at(-1))}, the UTC day is ${utcDay(0)}`);
      }
    } finally { await sink.close(); }
  });
});

test('T6: 400 and 413 drop the snapshot; 404, 429, 500, 503 and a refused connection keep it; a snapshot older than 30 days is never sent', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const refused = await refusedUrl();
      for (const [answer, keep] of [[400, false], [413, false], [404, true], [429, true], [500, true], [503, true], ['refused', true]] as const) {
        const home = await makeHome(root, `answer-${answer}`);
        await showNotice(home, sink);
        await seedQueue(home, sink, [utcDay(1)]);
        const before = sink.bodies.length;
        if (typeof answer === 'number') sink.setAnswer(answer);
        const result = await run(['report', '--json', '--no-scan'], home, answer === 'refused' ? refused : sink.url);
        assert.equal(result.status, 0, result.stderr);
        await settle();
        if (answer !== 'refused') assert.equal(sink.bodies.length - before, 2, `answer ${answer}: the send run made ${sink.bodies.length - before} requests, expected 2`);
        assert.deepEqual(await queuedDays(home), keep ? [utcDay(1), utcDay(0)] : [], `answer ${answer}: queue after the send run`);
      }
      sink.setAnswer(202);
      const home = await makeHome(root, 'old');
      await showNotice(home, sink);
      await seedQueue(home, sink, [utcDay(31), utcDay(1)]);
      const before = sink.bodies.length;
      const result = await run(['report', '--json', '--no-scan'], home, sink.url);
      assert.equal(result.status, 0, result.stderr);
      await settle();
      const days = sink.bodies.slice(before).map((body) => (JSON.parse(body) as { calendarDay: string }).calendarDay);
      assert.deepEqual(days, [utcDay(1), utcDay(0)], 'the send run did not post exactly the kept day inside 30 days and today');
    } finally { await sink.close(); }
  });
});

test('T7: under the helper environment, an ordinary verb with the switch on cannot reach the live aggregate address', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const home = await makeHome(root, 'home');
      await showNotice(home, sink);
      // The stub loads before the guard and stands in for the real fetch: a request the guard lets through lands
      // in the stub, never on the network, and the stub says so on stderr.
      const environment = spawnEnv({ ...homeEnvironment(home), NODE_OPTIONS: `--import ${pathToFileURL(fetchStub).href}` });
      delete environment.AIPLANAUDIT_TEST_TELEMETRY_BASE_URL;
      const child = spawn(process.execPath, [bin, 'report', '--json', '--no-scan'], { env: environment });
      let stderr = '';
      child.stdout.resume();
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      assert.equal(status, 0, stderr);
      assert.doesNotMatch(stderr, /fetch stub: a request reached/, 'the guard let a request to a non-loopback host through');
      // The guard refused the send, so the snapshot is kept for a later day.
      assert.deepEqual(await queuedDays(home), [utcDay(0)], 'no send to the live address was attempted and refused');
    } finally { await sink.close(); }
  });
});

test('T11: telemetry status reads effective on for the choice, and reason is never sendSwitch', async () => {
  await withTempFolder(async (root) => {
    const sink = await startSink(202);
    try {
      const home = await makeHome(root, 'home');
      const status = await run(['telemetry', 'status', '--json'], home, sink.url);
      assert.equal(status.status, 0, status.stderr);
      const document = JSON.parse(status.stdout) as { schema: string; choice: string; effective: string; reason: string };
      assert.equal(document.schema, 'aiplanaudit.telemetry-status.v1');
      assert.equal(document.choice, 'on');
      assert.equal(document.effective, 'on');
      assert.equal(document.reason, 'choice');
      const reasons: string[] = [document.reason];
      for (const environment of [{ DO_NOT_TRACK: '1' }, { AIPLANAUDIT_TELEMETRY: 'off' }, {}]) {
        reasons.push((JSON.parse((await run(['telemetry', 'status', '--json'], home, sink.url, environment)).stdout) as { reason: string }).reason);
      }
      reasons.push((JSON.parse((await run(['telemetry', 'off', '--json'], home, sink.url)).stdout) as { reason: string }).reason);
      reasons.push((JSON.parse((await run(['telemetry', 'on', '--json'], home, sink.url)).stdout) as { reason: string }).reason);
      reasons.push((JSON.parse((await run(['telemetry', '--json'], home, sink.url)).stdout) as { reason: string }).reason);
      assert.equal(reasons.includes('sendSwitch'), false, `a status document carried reason sendSwitch: ${reasons.join(', ')}`);
    } finally { await sink.close(); }
  });
});

interface HoldingSink {
  url: string;
  bodies: string[];
  arrivals: number[];
  // Resolves with performance.now() when the first request's body has ended; that request is held open.
  held: Promise<number>;
  // Answers the held request with the sink's status; every later request is answered with it at once.
  release: () => void;
  close: () => Promise<void>;
}

// A loopback sink like startSink that holds the first request open until the test releases it.
async function startHoldingSink(answer: number): Promise<HoldingSink> {
  const bodies: string[] = [];
  const arrivals: number[] = [];
  const sockets = new Set<Socket>();
  let seen: (at: number) => void = () => undefined;
  const held = new Promise<number>((resolve) => { seen = resolve; });
  let answerHeld: () => void = () => undefined;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      arrivals.push(performance.now());
      const respond = (): void => { response.writeHead(answer); response.end(); };
      if (bodies.length === 1) { answerHeld = respond; seen(arrivals[0] ?? 0); return; }
      respond();
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bodies,
    arrivals,
    held,
    release: () => answerHeld(),
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}

// The install id in the store, read through telemetry show --json in a copy of the home whose queue is emptied, so the
// one document shown is today's, built from the store; the home itself is not touched.
async function storedInstallId(home: string, sinkUrl: string, copy: string): Promise<unknown> {
  await cp(home, copy, { recursive: true });
  await writeFile(queueFile(copy), `${JSON.stringify({ schema: 'aiplanaudit.telemetry-queue.v1', snapshots: [] })}\n`);
  const shown = await run(['telemetry', 'show', '--json'], copy, sinkUrl);
  assert.equal(shown.status, 0, shown.stderr);
  return shownDocuments(shown.stdout)[0]?.installId;
}

test('T2.2: telemetry off holds against a send run already under way: no request starts after off returns, the cleared queue is not written back, the install id is the one off left', async (t) => {
  await withTempFolder(async (root) => {
    const setup = await startSink(202);
    const sink = await startHoldingSink(503);
    try {
      const home = await makeHome(root, 'home');
      await showNotice(home, setup);
      await seedQueue(home, setup, [utcDay(2), utcDay(1)]);
      const ordinary = run(['report', '--json', '--no-scan'], home, sink.url);
      const heldAt = await Promise.race([sink.held, ordinary.then((result) => {
        if (sink.bodies.length === 0) throw new Error(`the send run ended without a request: ${result.stderr}`);
        return sink.held;
      })]);
      const off = await run(['telemetry', 'off'], home, sink.url);
      assert.equal(off.status, 0, off.stderr);
      const offReturned = off.closedAt;
      const idAfterOff = await storedInstallId(home, sink.url, path.join(root, 'after-off'));
      const released = performance.now();
      sink.release();
      const result = await ordinary;
      assert.equal(result.status, 0, result.stderr);
      await settle();
      const days = await queuedDays(home);
      const idAfterRun = await storedInstallId(home, sink.url, path.join(root, 'after-run'));
      const heldId = (JSON.parse(sink.bodies[0] ?? '{}') as { installId?: unknown }).installId;
      const since = (at: number): string => `${Math.round(at - heldAt)} ms`;
      const times = `held request seen 0 ms, off returned ${since(offReturned)}, release sent ${since(released)}, run ended ${since(result.closedAt)}`;
      t.diagnostic(times);
      // Without a release inside the run's budget the run stops at its deadline and nothing below is tested.
      assert.ok(released - heldAt < budgetMs, `the held request was released after the run's ${budgetMs} ms budget: ${times}`);
      const afterOff = sink.bodies.filter((_, index) => (sink.arrivals[index] ?? 0) > offReturned)
        .map((body) => (JSON.parse(body) as { calendarDay: string }).calendarDay);
      const failures: string[] = [];
      if (afterOff.length !== 0) failures.push(`(a) ${afterOff.length} requests started after telemetry off returned, for days ${afterOff.join(', ')}`);
      if (days.length !== 0) failures.push(`(b) after both processes ended the queue holds ${days.join(', ')}`);
      if (typeof idAfterOff !== 'string' || idAfterRun !== idAfterOff || idAfterOff === heldId) failures.push(`(c) install id after off ${String(idAfterOff)}, after the run ${String(idAfterRun)}, in the held request ${String(heldId)}`);
      assert.deepEqual(failures, [], `${failures.join('; ')}; ${times}`);
    } finally {
      await setup.close();
      await sink.close();
    }
  });
});

// The install id each queued snapshot's payload carries, with its day, read from the file queuedDays reads.
async function queuedInstallIds(home: string): Promise<Array<{ calendarDay: string; installId: unknown }>> {
  try {
    const queue = JSON.parse(await readFile(queueFile(home), 'utf8')) as { snapshots: Array<{ calendarDay: string; payload?: { installId?: unknown } }> };
    return queue.snapshots.map((snapshot) => ({ calendarDay: snapshot.calendarDay, installId: snapshot.payload?.installId }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

test('T2.3: telemetry off then telemetry on inside a send run already under way: no request after off returns carries the old install id, and the queue holds no snapshot carrying it', async (t) => {
  await withTempFolder(async (root) => {
    const setup = await startSink(202);
    const sink = await startHoldingSink(503);
    try {
      const home = await makeHome(root, 'home');
      await showNotice(home, setup);
      await seedQueue(home, setup, [utcDay(2), utcDay(1)]);
      const runStart = performance.now();
      const ordinary = run(['report', '--json', '--no-scan'], home, sink.url);
      const heldAt = await Promise.race([sink.held, ordinary.then((result) => {
        if (sink.bodies.length === 0) throw new Error(`the send run ended without a request: ${result.stderr}`);
        return sink.held;
      })]);
      const off = await run(['telemetry', 'off'], home, sink.url);
      assert.equal(off.status, 0, off.stderr);
      const offReturned = off.closedAt;
      const on = await run(['telemetry', 'on'], home, sink.url);
      assert.equal(on.status, 0, on.stderr);
      const onReturned = on.closedAt;
      const released = performance.now();
      sink.release();
      const result = await ordinary;
      assert.equal(result.status, 0, result.stderr);
      await settle();
      const oldId = (JSON.parse(sink.bodies[0] ?? '{}') as { installId?: unknown }).installId;
      const idAfterRun = await storedInstallId(home, setup.url, path.join(root, 'after-run'));
      const days = await queuedDays(home);
      const queued = await queuedInstallIds(home);
      const since = (at: number): string => `${Math.round(at - runStart)} ms`;
      const times = `run start 0 ms, held request seen ${since(heldAt)}, off returned ${since(offReturned)}, on returned ${since(onReturned)}, release sent ${since(released)}, run ended ${since(result.closedAt)}`;
      t.diagnostic(times);
      t.diagnostic(`old install id ${String(oldId)}, store's install id after the run ${String(idAfterRun)}, queue after the run ${days.join(', ')}`);
      // The run's 2 s budget starts after its own start, so a release inside budgetMs of the run's start is inside it;
      // without that the run stops at its deadline and nothing below is tested.
      assert.ok(released - runStart < budgetMs, `the held request was released after the run's ${budgetMs} ms budget: ${times}`);
      assert.ok(typeof oldId === 'string', `the held request carried no install id: ${sink.bodies[0] ?? ''}`);
      const afterOff = sink.bodies.filter((_, index) => (sink.arrivals[index] ?? 0) > offReturned)
        .map((body) => JSON.parse(body) as { calendarDay: string; installId?: unknown })
        .filter((body) => body.installId === oldId).map((body) => body.calendarDay);
      const keptOld = queued.filter((snapshot) => snapshot.installId === oldId).map((snapshot) => snapshot.calendarDay);
      const failures: string[] = [];
      if (afterOff.length !== 0) failures.push(`(a) ${afterOff.length} requests started after telemetry off returned carry the old install id ${oldId}, for days ${afterOff.join(', ')}`);
      if (keptOld.length !== 0) failures.push(`(b) after both processes ended the queue holds ${days.join(', ')}, of which ${keptOld.join(', ')} carry the old install id ${oldId} (the store's id is ${String(idAfterRun)})`);
      assert.deepEqual(failures, [], `${failures.join('; ')}; ${times}`);
    } finally {
      await setup.close();
      await sink.close();
    }
  });
});
