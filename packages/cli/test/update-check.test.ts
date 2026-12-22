// The update check through the real entry point (the update-check round of the 0.1.0 release, UC1 to UC7 and UC10 to UC12).
// Every child runs through spawnEnv, so the network guard is loaded; each test points the feed at a loopback server it
// starts, counts and closes, and telemetry's send goes to the helper's shared loopback sink, which answers at once.
// Children are spawned without blocking, so each server answers while the child waits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, chmod, cp, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { verbRegistry } from '../src/registry.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const claudeFixture = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home');
const codexFixture = path.resolve('packages', 'engine', 'src', 'readers', 'codex', 'fixtures', '0.166.0', 'home');
const fetchStub = path.resolve('packages', 'cli', 'test', 'fetch-stub.mjs');
const noticeFirstLine = 'AI Plan Audit reads local usage files written by supported coding tools.';
const budgetMs = 2_000;
const marginMs = 3_000;
const newerVersion = '99.0.0';
const notesUrl = 'https://aiplanaudit.app/';

// The words file's entries this file pins through what the CLI prints (update-check-words.md).
const words = {
  current: 'AI Plan Audit is current.', // U-23
  offUpdateCheck: 'AIPLANAUDIT_UPDATE_CHECK has turned update checks off.', // U-17
  offDoNotTrack: 'DO_NOT_TRACK has turned update checks off.', // U-18
  feedRead: 'None of your raw events need newer readers to be parsed again.', // U-15
  feedNotRead: 'The release file was not read, so this command could not check which of your raw events newer readers could parse again.', // U-16
};

type FeedAnswer = 'silent' | 'notJson' | 'oversized' | 'redirect' | number | Record<string, unknown>;

interface FeedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
  arrivedAt: number;
}

interface Feed {
  url: string;
  requests: FeedRequest[];
  setAnswer: (answer: FeedAnswer) => void;
  close: () => Promise<void>;
}

function feedDocument(version: string, adapters: Record<string, string> = { claude: 'claude-2', codex: 'codex-2' }): Record<string, unknown> {
  return { schema: 'aiplanaudit.release-feed.v1', version, date: '2026-12-01', minNode: '22.15.0', notesUrl, adapters };
}

async function startFeed(initial: FeedAnswer): Promise<Feed> {
  let answer = initial;
  const requests: FeedRequest[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((request, response) => {
    const entry: FeedRequest = { method: request.method ?? '', url: request.url ?? '', headers: request.headers, body: '', arrivedAt: performance.now() };
    requests.push(entry);
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      entry.body = Buffer.concat(chunks).toString('utf8');
      if (answer === 'silent') return;
      if (typeof answer === 'number') { response.writeHead(answer, { 'content-type': 'application/json' }).end('{}'); return; }
      if (answer === 'redirect') { response.writeHead(301, { location: `http://127.0.0.1:1/releases.json` }).end(); return; }
      if (answer === 'notJson') { response.writeHead(200, { 'content-type': 'application/json' }).end('this is not JSON'); return; }
      if (answer === 'oversized') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(`{"padding":"${'x'.repeat(1024 * 1024 + 512 * 1024)}"}`);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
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

// A scratch home whose variables all point inside it; no opt-out is set unless a test sets one for its child.
function homeEnvironment(home: string, feedUrl: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, 'xdg-config'), XDG_DATA_HOME: path.join(home, 'xdg-data'),
    XDG_STATE_HOME: path.join(home, 'xdg-state'), XDG_CACHE_HOME: path.join(home, 'xdg-cache'),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'),
    CURSOR_CONFIG_DIR: path.join(home, 'cursor'), AIPLANAUDIT_HOME: path.join(home, 'store'),
    AIPLANAUDIT_TEST_FEED_BASE_URL: feedUrl };
  delete environment.DO_NOT_TRACK;
  delete environment.AIPLANAUDIT_TELEMETRY;
  delete environment.AIPLANAUDIT_UPDATE_CHECK;
  delete environment.AIPLANAUDIT_TEST_TELEMETRY_BASE_URL;
  return environment;
}

function spawnRun(args: string[], environment: NodeJS.ProcessEnv, input?: string): Promise<RunResult> {
  const child = spawn(process.execPath, [bin, ...args], { env: environment });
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

// Telemetry goes to the helper's shared sink (spawnEnv's default), which answers every send at once.
function run(args: string[], home: string, feedUrl: string, extra: NodeJS.ProcessEnv = {}, input?: string): Promise<RunResult> {
  return spawnRun(args, spawnEnv({ ...homeEnvironment(home, feedUrl), ...extra }), input);
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150));
const stateFile = (home: string): string => path.join(home, 'store', 'update-check.json');
const exists = async (file: string): Promise<boolean> => access(file).then(() => true, () => false);
// The generation time is the one field two runs of one report differ in.
const withoutTime = (stdout: string): string => stdout.replace(/"generatedAt":"[^"]+"/g, '"generatedAt":"t"');
const ordinary = ['report', '--json', '--no-scan'];

let cachedVersion: string | undefined;
// The package version, read from the built CLI's bare --version, never from a constant.
async function packageVersion(): Promise<string> {
  if (cachedVersion) return cachedVersion;
  const result = await spawnRun(['--version'], spawnEnv({ ...process.env }));
  assert.equal(result.status, 0, result.stderr);
  cachedVersion = result.stdout.trim();
  return cachedVersion;
}

// A home past its first run: a first report through the entry point shows the first-run notice on its stderr and
// makes no feed request (ruling 49 item 5).
async function pastFirstRun(home: string, feed: Feed): Promise<void> {
  const before = feed.requests.length;
  const first = await run(['report', '--json'], home, feed.url);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stderr.includes(noticeFirstLine), 'the first report did not show the first-run notice');
  await settle();
  assert.equal(feed.requests.length, before, 'the run that showed the first-run notice made a feed request');
  assert.equal(await exists(stateFile(home)), false, 'the run that showed the first-run notice wrote update-check.json');
}

async function withFeed(initial: FeedAnswer, body: (root: string, feed: Feed) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const feed = await startFeed(initial);
    try { await body(root, feed); } finally { await feed.close(); }
  });
}

test('UC1: past the first run, an ordinary command makes one feed request, the next none, and one again after 24 hours', async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    assert.equal(await exists(stateFile(home)), false);
    const first = await run(ordinary, home, feed.url);
    assert.equal(first.status, 0, first.stderr);
    await settle();
    assert.equal(feed.requests.length, 1, `UC1: the first ordinary command past the first run made ${feed.requests.length} feed requests, expected 1`);
    assert.equal(feed.requests[0]?.method, 'GET');
    assert.equal(feed.requests[0]?.url, '/releases.json');
    const second = await run(ordinary, home, feed.url);
    assert.equal(second.status, 0, second.stderr);
    await settle();
    assert.equal(feed.requests.length, 1, 'UC1: a second ordinary command inside 24 hours made a feed request');
    // Set-up in the test's own home: the last check 25 hours back, in the state file's schema.
    const checkedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await writeFile(stateFile(home), `${JSON.stringify({ schema: 'aiplanaudit.update-check-state.v1', checkedAt, version: null })}\n`);
    const third = await run(ordinary, home, feed.url);
    assert.equal(third.status, 0, third.stderr);
    await settle();
    assert.equal(feed.requests.length, 2, 'UC1: an ordinary command 25 hours after the last check made no feed request');
  });
});

// Set-up in the test's own home: a state file in its schema whose last check is 25 hours back, so the check is due.
async function writeDueState(home: string): Promise<string> {
  const checkedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  const bytes = `${JSON.stringify({ schema: 'aiplanaudit.update-check-state.v1', checkedAt, version: null })}\n`;
  await writeFile(stateFile(home), bytes);
  return bytes;
}

// The store's files in the data folder (store.db, with -wal and -shm when SQLite leaves them).
async function removeStore(home: string): Promise<void> {
  for (const name of ['store.db', 'store.db-wal', 'store.db-shm']) await rm(path.join(home, 'store', name), { force: true });
}

// Whether a file system operation succeeds; a probe that fails is cleaned up by its caller.
const succeeds = async (operation: () => Promise<unknown>): Promise<boolean> => operation().then(() => true, () => false);

// A line the daily check writes on stderr: the failure line at the base, or the found-version line (U-24).
const checkLines = (stderr: string): string[] => stderr.split('\n')
  .filter((line) => line.startsWith('Update check failed') || /^AI Plan Audit \S+ is available\./.test(line));

test('UC1-G1: past the first run, an ordinary command whose state record cannot be written makes no feed request, and the same home with the record writable makes one', async (t) => {
  await withTempFolder(async (root) => {
    const setup = await startFeed({});
    const readOnlyFeed = await startFeed({});
    const controlFeed = await startFeed({});
    const home = await makeHome(root, 'read-only');
    const dataFolder = path.join(home, 'store');
    const probeSource = path.join(root, 'probe-source.json');
    const probeFile = path.join(dataFolder, `.uc1-g1-probe-${process.pid}`);
    let modesChanged = false;
    try {
      const document = feedDocument(await packageVersion());
      for (const feed of [setup, readOnlyFeed, controlFeed]) feed.setAnswer(document);
      await pastFirstRun(home, setup);
      // Set-up ruled by ruling 53 item 1: telemetry's off choice saved, the store removed, a valid state file due.
      const off = await run(['telemetry', 'off'], home, setup.url);
      assert.equal(off.status, 0, off.stderr);
      await removeStore(home);
      const stateBytes = await writeDueState(home);
      const control = path.join(root, 'writable');
      await cp(home, control, { recursive: true });
      modesChanged = true;
      await chmod(dataFolder, 0o555);
      await chmod(stateFile(home), 0o444);
      // The self-proof: the two operations the state write makes, a new file in the data folder, then a rename over
      // the state file. The rename's source holds the state file's own bytes, so a rename that succeeds changes nothing.
      const newFile = await succeeds(() => writeFile(probeFile, stateBytes));
      await writeFile(probeSource, stateBytes);
      const renameOver = await succeeds(() => rename(probeSource, stateFile(home)));
      if (newFile && renameOver) {
        t.skip(`UC1-G1: the state record could be written on this host (a new file in a 0o555 folder and a rename over a 0o444 file both succeeded; platform ${process.platform}, uid ${process.getuid?.() ?? 'none'})`);
        return;
      }
      const readOnly = await run(['sources'], home, readOnlyFeed.url);
      await settle();
      assert.equal(readOnlyFeed.requests.length, 0, `UC1-G1: an ordinary command whose state record cannot be written made ${readOnlyFeed.requests.length} feed requests, expected 0`);
      assert.deepEqual(checkLines(readOnly.stderr), [], 'UC1-G1: the update check wrote a line on stderr');
      assert.equal(readOnly.status, 0, `UC1-G1: sources exited ${readOnly.status}: ${readOnly.stderr}`);
      // The positive control: a copy of the same home with neither mode changed.
      const writable = await run(['sources'], control, controlFeed.url);
      await settle();
      assert.equal(writable.status, 0, writable.stderr);
      assert.equal(controlFeed.requests.length, 1, `UC1-G1: the same home with the record writable made ${controlFeed.requests.length} feed requests, expected 1`);
    } finally {
      if (modesChanged) {
        await chmod(dataFolder, 0o755);
        await chmod(stateFile(home), 0o644).catch(() => undefined);
      }
      await unlink(probeFile).catch(() => undefined);
      await unlink(probeSource).catch(() => undefined);
      for (const feed of [setup, readOnlyFeed, controlFeed]) await feed.close();
    }
  });
});

test('UC1-CF1a: past the first run, a state file that is not JSON reads as absent: one feed request, the file rewritten in its schema, then none', async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    await writeFile(stateFile(home), '{"schema":');
    const first = await run(ordinary, home, feed.url);
    assert.equal(first.status, 0, first.stderr);
    await settle();
    assert.equal(feed.requests.length, 1, `UC1-CF1a: an ordinary command over a state file that is not JSON made ${feed.requests.length} feed requests, expected 1`);
    const state = JSON.parse(await readFile(stateFile(home), 'utf8')) as { schema?: unknown };
    assert.equal(state.schema, 'aiplanaudit.update-check-state.v1', 'UC1-CF1a: the state file was not rewritten in its schema');
    const second = await run(ordinary, home, feed.url);
    assert.equal(second.status, 0, second.stderr);
    await settle();
    assert.equal(feed.requests.length, 1, 'UC1-CF1a: a second ordinary command after the state file was rewritten made a feed request');
  });
});

test('UC1-CF1b: past the first run, a state file that cannot be read stops the check, and a readable one due makes one request', async (t) => {
  await withTempFolder(async (root) => {
    const setup = await startFeed({});
    const folderFeed = await startFeed({});
    const lockedFeed = await startFeed({});
    const controlFeed = await startFeed({});
    const base = await makeHome(root, 'base');
    const lockedHome = path.join(root, 'locked');
    let locked = false;
    try {
      const document = feedDocument(await packageVersion());
      for (const feed of [setup, folderFeed, lockedFeed, controlFeed]) feed.setAnswer(document);
      await pastFirstRun(base, setup);
      const folderHome = path.join(root, 'folder');
      const control = path.join(root, 'control');
      await cp(base, folderHome, { recursive: true });
      await cp(base, lockedHome, { recursive: true });
      await cp(base, control, { recursive: true });
      // (i) A directory in the state file's place, on every platform (readFile answers EISDIR).
      await mkdir(stateFile(folderHome));
      // (ii) A valid state file due, which cannot be read (mode 0o000) but which a rename could still replace.
      const lockSkip = process.platform === 'win32' ? `platform ${process.platform} has no unreadable file mode`
        : process.getuid?.() === 0 ? `uid 0 reads a file of mode 0o000 (platform ${process.platform})` : undefined;
      if (!lockSkip) {
        await writeDueState(lockedHome);
        locked = true;
        await chmod(stateFile(lockedHome), 0o000);
      }
      await writeDueState(control);
      const folder = await run(ordinary, folderHome, folderFeed.url);
      const unreadable = lockSkip ? undefined : await run(ordinary, lockedHome, lockedFeed.url);
      const readable = await run(ordinary, control, controlFeed.url);
      await settle();
      assert.equal(folderFeed.requests.length, 0, `UC1-CF1b (i): an ordinary command with a directory in the state file's place made ${folderFeed.requests.length} feed requests, expected 0`);
      assert.equal(folder.status, readable.status, `UC1-CF1b (i): exit code ${folder.status} against the control's ${readable.status}: ${folder.stderr}`);
      if (lockSkip) t.diagnostic(`UC1-CF1b (ii) skipped: ${lockSkip}`);
      else assert.equal(lockedFeed.requests.length, 0, `UC1-CF1b (ii): an ordinary command with an unreadable state file made ${lockedFeed.requests.length} feed requests, expected 0 (exit ${unreadable?.status})`);
      // The positive control: a readable state file 25 hours old.
      assert.equal(readable.status, 0, readable.stderr);
      assert.equal(controlFeed.requests.length, 1, `UC1-CF1b: the control with a readable state file due made ${controlFeed.requests.length} feed requests, expected 1`);
    } finally {
      if (locked) await chmod(stateFile(lockedHome), 0o600).catch(() => undefined);
      for (const feed of [setup, folderFeed, lockedFeed, controlFeed]) await feed.close();
    }
  });
});

test('UC2: against a feed that never answers, report writes the same output, the request comes after it, and the process ends inside the cap', async () => {
  await withTempFolder(async (root) => {
    const silent = await startFeed('silent');
    const refused = await refusedUrl();
    try {
      // One home past its first run, then copied: both runs read the same store and ids, neither has update-check.json.
      const silentHome = await makeHome(root, 'silent');
      await pastFirstRun(silentHome, silent);
      const refusedHome = path.join(root, 'refused');
      await cp(silentHome, refusedHome, { recursive: true });
      const answered = await run(ordinary, refusedHome, refused);
      const waited = await run(ordinary, silentHome, silent.url);
      await settle();
      assert.equal(silent.requests.length, 1, `UC2: the ordinary command made ${silent.requests.length} requests to the silent feed, expected 1`);
      assert.equal(waited.status, answered.status);
      assert.equal(withoutTime(waited.stdout), withoutTime(answered.stdout));
      const arrival = silent.requests[0]?.arrivedAt ?? 0;
      assert.ok(arrival >= waited.lastOutputAt, 'UC2: the feed request arrived before the command\'s stdout was complete');
      const tail = waited.closedAt - waited.lastOutputAt;
      assert.ok(tail < budgetMs + marginMs, `UC2: the process ended ${Math.round(tail)} ms after its output against a silent feed`);
    } finally { await silent.close(); }
  });
});

test('UC2: a feed failure (404, 500, a 301, a body that is not JSON, a body over 1 MiB) changes nothing the user sees and is tried once a day', { timeout: 120_000 }, async () => {
  await withTempFolder(async (root) => {
    const refused = await refusedUrl();
    const base = await makeHome(root, 'base');
    const first = await startFeed(404);
    try { await pastFirstRun(base, first); } finally { await first.close(); }
    const baselineHome = path.join(root, 'baseline');
    await cp(base, baselineHome, { recursive: true });
    const baseline = await run(ordinary, baselineHome, refused);
    assert.equal(baseline.status, 0, baseline.stderr);
    const failures: Array<[string, FeedAnswer]> = [['404', 404], ['500', 500], ['301', 'redirect'], ['not JSON', 'notJson'], ['over 1 MiB', 'oversized']];
    for (const [name, answer] of failures) {
      const feed = await startFeed(answer);
      try {
        const home = path.join(root, `failure-${name.replace(/\W+/g, '-')}`);
        await cp(base, home, { recursive: true });
        const failed = await run(ordinary, home, feed.url);
        await settle();
        assert.equal(feed.requests.length, 1, `UC2 ${name}: the ordinary command made ${feed.requests.length} feed requests, expected 1`);
        assert.equal(failed.status, baseline.status, `UC2 ${name}: exit code`);
        assert.equal(withoutTime(failed.stdout), withoutTime(baseline.stdout), `UC2 ${name}: stdout`);
        assert.equal(failed.stderr, baseline.stderr, `UC2 ${name}: stderr`);
        const again = await run(ordinary, home, feed.url);
        assert.equal(again.status, 0, again.stderr);
        await settle();
        assert.equal(feed.requests.length, 1, `UC2 ${name}: a second ordinary command made a feed request inside 24 hours`);
      } finally { await feed.close(); }
    }
  });
});

test('UC3: past the first run, the statusline hook, help, --help and bare --version never run the daily check', async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5 } } });
    for (const [words, stdin] of [[['statusline'], input], [['help'], undefined], [['--help'], undefined], [['report', '--help'], undefined], [['--version'], undefined]] as Array<[string[], string | undefined]>) {
      await run(words, home, feed.url, {}, stdin);
      await settle();
      assert.equal(feed.requests.length, 0, `UC3: ${words.join(' ')} made a feed request`);
      assert.equal(await exists(stateFile(home)), false, `UC3: ${words.join(' ')} wrote update-check.json`);
    }
    // The positive control: the same home runs the daily check on an ordinary command.
    await run(ordinary, home, feed.url);
    await settle();
    assert.equal(feed.requests.length, 1, `UC3: an ordinary command after them made ${feed.requests.length} feed requests, expected 1`);
  });
});

// UC3-mark (ruling 53 item 4): every registry verb is decided. The daily list runs the daily check; the never list
// does not. `telemetry` is one registry name for every action; `version` is daily without --check and never with it;
// the `statusline` name is the hook. --help and bare --version are not registry names and are listed for completeness.
const dailyVerbs = new Set(['statusline install', 'statusline remove', 'scan', 'sources', 'telemetry', 'report', 'quota',
  'rate', 'drift', 'prices', 'reconcile', 'receipt', 'export', 'cursor import', 'import', 'version']);
const neverVerbs = new Set(['statusline', 'update', 'doctor', 'help', 'version --check', '--help', '--version']);

test('UC3-mark: every verb in the registry is on the daily list or the never list', () => {
  const undecided = verbRegistry.map((verb) => verb.name).filter((name) => !dailyVerbs.has(name) && !neverVerbs.has(name));
  assert.deepEqual(undecided, [], `UC3-mark: registry verbs on neither the daily nor the never list: ${undecided.join(', ')}`);
});

test('UC3: update, doctor and version --check each make exactly their own request and write no daily state, first run or not', async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const past = await makeHome(root, 'past');
    await pastFirstRun(past, feed);
    const fresh = await makeHome(root, 'fresh');
    for (const [name, home] of [['past its first run', past], ['fresh', fresh]] as Array<[string, string]>) {
      for (const words of [['update'], ['doctor'], ['version', '--check']]) {
        const before = feed.requests.length;
        await run(words, home, feed.url);
        await settle();
        assert.equal(feed.requests.length - before, 1, `UC3: ${words.join(' ')} on a home ${name} made ${feed.requests.length - before} feed requests, expected 1`);
        assert.equal(await exists(stateFile(home)), false, `UC3: ${words.join(' ')} on a home ${name} wrote update-check.json`);
      }
    }
  });
});

test('UC4: a newer version on the feed ends stderr with the found-version line and leaves stdout as it is', async () => {
  await withTempFolder(async (root) => {
    const current = await startFeed(feedDocument(await packageVersion()));
    const newer = await startFeed(feedDocument(newerVersion));
    try {
      const currentHome = await makeHome(root, 'current');
      await pastFirstRun(currentHome, current);
      const newerHome = path.join(root, 'newer');
      await cp(currentHome, newerHome, { recursive: true });
      const plain = await run(ordinary, currentHome, current.url);
      const found = await run(ordinary, newerHome, newer.url);
      await settle();
      assert.equal(newer.requests.length, 1, `UC4: the ordinary command made ${newer.requests.length} requests to the newer feed, expected 1`);
      assert.equal(found.status, plain.status);
      assert.equal(withoutTime(found.stdout), withoutTime(plain.stdout));
      // U-24: `AI Plan Audit ${version} is available.` with ` Notes: ${notesUrl}` when the notes address is passed.
      const lines = found.stderr.split('\n').filter((line) => line !== '');
      const last = lines.at(-1) ?? '';
      assert.ok(last === `AI Plan Audit ${newerVersion} is available.` || last === `AI Plan Audit ${newerVersion} is available. Notes: ${notesUrl}`,
        `UC4: stderr does not end with the found-version line: ${JSON.stringify(found.stderr)}`);
      assert.equal(lines.filter((line) => line.startsWith(`AI Plan Audit ${newerVersion} is available.`)).length, 1, 'UC4: the found-version line is not written once');
    } finally {
      await current.close();
      await newer.close();
    }
  });
});

const offValues: Array<[string, string, string]> = [
  ...['1', 'true', 'yes', ' ', 'TRUE', 'Yes'].map((value): [string, string, string] => ['DO_NOT_TRACK', value, words.offDoNotTrack]),
  ...['off', '0', 'false', 'no', 'maybe', 'OFF', 'False', 'NO', 'Maybe'].map((value): [string, string, string] => ['AIPLANAUDIT_UPDATE_CHECK', value, words.offUpdateCheck]),
];
const onValues: Array<[string, string]> = [
  ...['', '0', 'false', 'FALSE'].map((value): [string, string] => ['DO_NOT_TRACK', value]),
  ...['', 'on', '1', 'true', 'yes', 'ON', 'True', 'YES'].map((value): [string, string] => ['AIPLANAUDIT_UPDATE_CHECK', value]),
];

test('UC5: each opt-out value stops every request, writes no state, and version --check and doctor name the variable', { timeout: 300_000 }, async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    for (const [variable, value, line] of offValues) {
      const named = `${variable}=${JSON.stringify(value)}`;
      const extra = { [variable]: value };
      const report = await run(ordinary, home, feed.url, extra);
      assert.equal(report.status, 0, `${named}: ${report.stderr}`);
      const versionText = await run(['version', '--check'], home, feed.url, extra);
      assert.equal(versionText.status, 0, `${named}: version --check exit code`);
      assert.ok(versionText.stdout.split('\n').includes(`Update: ${line}`), `UC5 ${named}: version --check does not print the off line: ${versionText.stdout}`);
      const versionJson = await run(['version', '--check', '--json'], home, feed.url, extra);
      assert.equal(versionJson.status, 0);
      assert.equal((JSON.parse(versionJson.stdout) as { check: { status: string } }).check.status, 'disabled');
      const doctorText = await run(['doctor'], home, feed.url, extra);
      assert.equal(doctorText.status, 0, `${named}: doctor exit code`);
      assert.ok(doctorText.stdout.split('\n').includes(`Feed: ${line}`), `UC5 ${named}: doctor does not print the off line`);
      const doctorJson = await run(['doctor', '--json'], home, feed.url, extra);
      assert.equal(doctorJson.status, 0);
      assert.equal((JSON.parse(doctorJson.stdout) as { feed: { status: string } }).feed.status, 'disabled');
      const update = await run(['update'], home, feed.url, extra);
      assert.match(update.stdout, /^Re-parsed with built-in readers: \d+ attempted, \d+ converted, /m, `UC5 ${named}: update did not report its re-parse counts`);
      await settle();
      assert.equal(feed.requests.length, 0, `UC5 ${named}: an opted-out command made a feed request`);
      assert.equal(await exists(stateFile(home)), false, `UC5 ${named}: update-check.json was written`);
    }
  });
});

test('UC5: values that are not an opt-out leave the daily check on', { timeout: 120_000 }, async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    for (const [variable, value] of onValues) {
      const named = `${variable}=${JSON.stringify(value)}`;
      await rm(stateFile(home), { force: true });
      const before = feed.requests.length;
      const report = await run(ordinary, home, feed.url, { [variable]: value });
      assert.equal(report.status, 0, `${named}: ${report.stderr}`);
      await settle();
      assert.equal(feed.requests.length - before, 1, `UC5 ${named}: report made ${feed.requests.length - before} feed requests, expected 1`);
    }
  });
});

test('UC6: version --check accepts a feed naming Cursor and still refuses a bad adapter manifest (WT-01)', async () => {
  await withFeed({}, async (root, feed) => {
    const version = await packageVersion();
    const home = await makeHome(root, 'home');
    feed.setAnswer(feedDocument(version, { claude: 'claude-2', codex: 'codex-2', cursor: 'cursor-1' }));
    const accepted = await run(['version', '--check', '--json'], home, feed.url);
    const acceptedCheck = (JSON.parse(accepted.stdout) as { check: { status: string; feed: { adapters: Record<string, string> } | null } }).check;
    assert.equal(acceptedCheck.status, 'current', `UC6: a feed with claude, codex and cursor-1 was not accepted: ${JSON.stringify(acceptedCheck)}`);
    assert.equal(accepted.status, 0);
    const refusedManifests: Array<[string, Record<string, string>]> = [
      ['missing codex', { claude: 'claude-2', cursor: 'cursor-1' }],
      ['another key', { claude: 'claude-2', codex: 'codex-2', cursor: 'cursor-1', copilot: 'copilot-1' }],
      ['a cursor value not cursor-<n>', { claude: 'claude-2', codex: 'codex-2', cursor: 'cursor-one' }],
    ];
    for (const [name, adapters] of refusedManifests) {
      feed.setAnswer(feedDocument(version, adapters));
      const refused = await run(['version', '--check', '--json'], home, feed.url);
      assert.equal((JSON.parse(refused.stdout) as { check: { status: string } }).check.status, 'refused', `UC6 ${name}: not refused`);
      assert.equal(refused.status, 2, `UC6 ${name}: exit code`);
    }
  });
});

test('UC7: each feed request is a plain GET of /releases.json with no body, cookie, install id or version', async () => {
  await withFeed({}, async (root, feed) => {
    const version = await packageVersion();
    feed.setAnswer(feedDocument(version));
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    const shown = await run(['telemetry', 'show', '--json'], home, feed.url);
    assert.equal(shown.status, 0, shown.stderr);
    const parsed = JSON.parse(shown.stdout) as unknown;
    const installId = String(((Array.isArray(parsed) ? parsed[0] : parsed) as { installId?: unknown }).installId ?? '');
    assert.ok(installId.length > 0, 'telemetry show --json named no install id');
    await run(ordinary, home, feed.url);
    for (const words of [['version', '--check'], ['doctor'], ['update']]) await run(words, home, feed.url);
    await settle();
    assert.ok(feed.requests.length >= 1, 'UC7: no feed request was recorded');
    for (const request of feed.requests) {
      assert.equal(request.method, 'GET');
      assert.equal(request.url, '/releases.json', 'UC7: the request has another path or a query string');
      assert.equal(request.body, '');
      assert.equal(request.headers.cookie, undefined, 'UC7: the request carried a cookie');
      for (const [name, value] of Object.entries(request.headers)) {
        const text = Array.isArray(value) ? value.join(', ') : String(value);
        assert.equal(text.includes(installId), false, `UC7: header ${name} carries the install id`);
        assert.equal(text.includes(version), false, `UC7: header ${name} carries the package version`);
      }
    }
  });
});

test('UC10: with a current feed, version --check, doctor and update each make one request and print the feed\'s result', async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    const version = await run(['version', '--check'], home, feed.url);
    await settle();
    assert.ok(version.stdout.split('\n').includes(`Update: ${words.current}`), `UC10: version --check does not print the current line: ${version.stdout}`);
    assert.equal(version.status, 0);
    assert.equal(feed.requests.length, 1, 'UC10: version --check did not make one request');
    const doctor = await run(['doctor'], home, feed.url);
    await settle();
    assert.equal(feed.requests.length, 2, 'UC10: doctor did not make one request');
    assert.ok(doctor.stdout.split('\n').includes(`Feed: ${words.current}`), 'UC10: doctor does not print the feed\'s result');
    const update = await run(['update'], home, feed.url);
    await settle();
    assert.equal(feed.requests.length, 3, 'UC10: update did not make one request');
    assert.equal(update.status, 0, update.stderr);
    const lines = update.stdout.split('\n');
    assert.ok(lines.includes(`Feed: ${words.current}`), 'UC10: update does not print the feed\'s result');
    assert.ok(lines.includes(words.feedRead), `UC10: update does not print the raw-event line for a read feed: ${update.stdout}`);
  });
});

test('UC10: update names a feed that was not read in its raw-event line', async () => {
  await withTempFolder(async (root) => {
    const feed = await startFeed({});
    try {
      const home = await makeHome(root, 'home');
      await pastFirstRun(home, feed);
    } finally { await feed.close(); }
    const update = await run(['update'], path.join(root, 'home'), await refusedUrl());
    assert.ok(update.stdout.split('\n').includes(words.feedNotRead), `UC10: update does not print the raw-event line for a feed not read: ${update.stdout}`);
  });
});

test('UC10: against a feed that never answers, version --check reports the 10 s limit and exits 3', { timeout: 60_000 }, async () => {
  await withFeed('silent', async (root, feed) => {
    const home = await makeHome(root, 'home');
    const version = await run(['version', '--check', '--json'], home, feed.url);
    const check = (JSON.parse(version.stdout) as { check: { status: string; detail: string } }).check;
    assert.equal(check.status, 'unreachable', `UC10: version --check against a silent feed: ${JSON.stringify(check)}`);
    assert.match(check.detail, /10000 ms|10 s(econds?)?\b/);
    assert.equal(version.status, 3);
    assert.equal(feed.requests.length, 1);
  });
});

test('UC11: the spawn helper switches the daily check off unless the caller points it at loopback or sets the variable', () => {
  const plain = spawnEnv({ PATH: process.env.PATH ?? '' });
  assert.equal(plain.AIPLANAUDIT_UPDATE_CHECK, 'off');
  assert.equal(plain.AIPLANAUDIT_TEST_FEED_BASE_URL, undefined);
  const pointed = spawnEnv({ AIPLANAUDIT_TEST_FEED_BASE_URL: 'http://127.0.0.1:9' });
  assert.equal(pointed.AIPLANAUDIT_TEST_FEED_BASE_URL, 'http://127.0.0.1:9');
  assert.equal(pointed.AIPLANAUDIT_UPDATE_CHECK, undefined);
  assert.equal(spawnEnv({ AIPLANAUDIT_UPDATE_CHECK: '' }).AIPLANAUDIT_UPDATE_CHECK, '');
  assert.equal(spawnEnv({ AIPLANAUDIT_UPDATE_CHECK: 'on' }).AIPLANAUDIT_UPDATE_CHECK, 'on');
  assert.equal(spawnEnv({ DO_NOT_TRACK: '', AIPLANAUDIT_TEST_FEED_BASE_URL: 'http://127.0.0.1:9' }).DO_NOT_TRACK, '');
  // A non-loopback override is never passed on as the caller's own: the check is switched off instead.
  const live = spawnEnv({ AIPLANAUDIT_TEST_FEED_BASE_URL: 'https://example.invalid' });
  assert.equal(live.AIPLANAUDIT_UPDATE_CHECK, 'off');
});

test('UC11: a child with the check on and no feed override cannot reach the live feed address', async () => {
  await withFeed({}, async (root, feed) => {
    const home = await makeHome(root, 'home');
    await pastFirstRun(home, feed);
    // The stub loads before the guard and stands in for the real fetch: a request the guard lets through lands
    // in the stub, never on the network, and the stub says so on stderr.
    // Telemetry is switched off for this child (AIPLANAUDIT_TELEMETRY=off), so its loopback send never reaches the stub.
    const environment = spawnEnv({ ...homeEnvironment(home, feed.url), AIPLANAUDIT_TELEMETRY: 'off', NODE_OPTIONS: `--import ${pathToFileURL(fetchStub).href}` });
    delete environment.AIPLANAUDIT_TEST_FEED_BASE_URL;
    delete environment.AIPLANAUDIT_UPDATE_CHECK;
    const result = await spawnRun(ordinary, environment);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /fetch stub: a request reached/, 'the guard let a request to a non-loopback host through');
    // The daily check writes its state for every attempt: the attempt was made and refused.
    assert.equal(await exists(stateFile(home)), true, 'UC11: no daily check against the live address was attempted and refused');
    assert.equal(feed.requests.length, 0);
  });
});

test('UC12: the run that shows the first-run notice makes no feed request, and the next report makes one', async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    const first = await run(['report', '--json'], home, feed.url);
    assert.equal(first.status, 0, first.stderr);
    assert.ok(first.stderr.includes(noticeFirstLine), 'the first report did not show the first-run notice');
    await settle();
    assert.equal(feed.requests.length, 0, 'UC12: the run that showed the first-run notice made a feed request');
    assert.equal(await exists(stateFile(home)), false, 'UC12: the run that showed the first-run notice wrote update-check.json');
    const next = await run(['report', '--json'], home, feed.url);
    assert.equal(next.status, 0, next.stderr);
    await settle();
    assert.equal(feed.requests.length, 1, `UC12: the next report made ${feed.requests.length} feed requests, expected 1`);
  });
});

test('UC12: on a fresh home, an ordinary command that shows no notice makes no feed request and writes no state', async () => {
  await withFeed({}, async (root, feed) => {
    feed.setAnswer(feedDocument(await packageVersion()));
    const home = await makeHome(root, 'home');
    const sources = await run(['sources'], home, feed.url);
    assert.equal(sources.status, 0, sources.stderr);
    assert.equal(sources.stderr.includes(noticeFirstLine), false, 'sources showed the first-run notice');
    await settle();
    assert.equal(feed.requests.length, 0, 'UC12: sources on a fresh home made a feed request');
    assert.equal(await exists(stateFile(home)), false, 'UC12: sources on a fresh home wrote update-check.json');
  });
});
