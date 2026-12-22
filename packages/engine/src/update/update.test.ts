import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { ManualClock } from '../clock.js';
import { hashValue, openStore, type Store } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';

interface ReleaseFeed {
  schema: 'aiplanaudit.release-feed.v1';
  version: string;
  date: string;
  minNode: string;
  notesUrl: string;
  adapters: { claude: string; codex: string };
}

interface UpdateModule {
  FEED_CHECK_ENABLED: boolean;
  RELEASE_FEED_URL: string;
  FEED_MAX_BYTES: number;
  FEED_TIMEOUT_MS: number;
  UPDATE_CHECK_INTERVAL_MS: number;
  updateCheckStatePath(storeOverride?: string): string;
  parseReleaseFeed(body: string): ReleaseFeed;
  releaseFeedUrl(environment?: NodeJS.ProcessEnv): string;
  readReleaseFeed(options?: { url?: string; clock?: ManualClock }): Promise<ReleaseFeed>;
  checkForUpdate(options: {
    currentVersion: string;
    enabled?: boolean;
    environment?: NodeJS.ProcessEnv;
    clock?: ManualClock;
  }): Promise<{ status: string; feed: ReleaseFeed | null; detail: string; exitCode: number }>;
  reparseRawEvents(store: Store, readerVersions?: { claude: string; codex: string }): Promise<{
    attempted: number; eventsConverted: number; recordsAdded: number; recordsUpdated: number; remaining: number;
  }>;
  rawEventsForManifest(store: Store, adapters: { claude: string; codex: string }): Array<{
    vendor: string; count: number; fromReaderVersions: string[]; targetReaderVersion: string;
  }>;
  maybeRunDailyUpdateCheck(options: {
    storeOverride: string;
    currentVersion: string;
    enabled?: boolean;
    environment?: NodeJS.ProcessEnv;
    clock?: ManualClock;
  }): Promise<{ status: string; checked: boolean; newerVersion: string | null }>;
}

async function updateModule(): Promise<UpdateModule> {
  const modulePath: string = './index.js';
  return import(modulePath) as Promise<UpdateModule>;
}

const fixtures = path.resolve('packages', 'engine', 'src', 'update', 'fixtures');

async function withFeedServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (baseUrl: string, requests: () => number) => Promise<void>,
): Promise<void> {
  let count = 0;
  const server = createServer((request, response) => { count += 1; handler(request, response); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run(`http://127.0.0.1:${address.port}`, () => count);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('release feed fixtures expose the strict architecture fields and adapter manifest', async () => {
  const module = await updateModule();
  const older = module.parseReleaseFeed(await readFile(path.join(fixtures, 'older.json'), 'utf8'));
  const newer = module.parseReleaseFeed(await readFile(path.join(fixtures, 'newer.json'), 'utf8'));
  assert.deepEqual(Object.keys(newer).sort(), ['adapters', 'date', 'minNode', 'notesUrl', 'schema', 'version']);
  assert.deepEqual(Object.keys(newer.adapters).sort(), ['claude', 'codex']);
  assert.equal(older.version, '0.0.9');
  assert.equal(newer.version, '0.2.0');
  assert.equal(newer.adapters.claude, 'claude-3');
  assert.match(await readFile(path.join(fixtures, 'README.md'), 'utf8'), /synthetic.*architecture field list/is);
});

test('release feed refuses malformed and hostile bodies', async () => {
  const module = await updateModule();
  const valid = JSON.parse(await readFile(path.join(fixtures, 'newer.json'), 'utf8')) as Record<string, unknown>;
  const cases: unknown[] = [
    'not json',
    { ...valid, extra: true },
    Object.fromEntries(Object.entries(valid).filter(([key]) => key !== 'date')),
    { ...valid, version: 'v2' },
    { ...valid, minNode: 'latest' },
    { ...valid, date: '2026-02-30' },
    { ...valid, notesUrl: 'http://aiplanaudit.app/releases/0.2.0' },
    { ...valid, notesUrl: 'https://example.invalid/releases/0.2.0' },
    { ...valid, adapters: { claude: 'claude-3', cursor: 'cursor-1' } },
  ];
  for (const body of cases) {
    assert.throws(() => module.parseReleaseFeed(typeof body === 'string' ? body : JSON.stringify(body)), /release feed/i);
  }
});

test('release feed refusals name the notesUrl and the loopback override in their final words', async () => {
  const module = await updateModule();
  const valid = JSON.parse(await readFile(path.join(fixtures, 'newer.json'), 'utf8')) as Record<string, unknown>;
  assert.throws(() => module.parseReleaseFeed(JSON.stringify({ ...valid, notesUrl: 'http://aiplanaudit.app/releases/0.2.0' })),
    { message: 'release feed notesUrl is invalid' });
  assert.throws(() => module.releaseFeedUrl({ AIPLANAUDIT_TEST_FEED_BASE_URL: 'http://localhost:47901' }),
    { message: 'release feed test override must use HTTP with 127.0.0.1 or [::1]' });
});

test('release feed applies its byte limit and injected-clock deadline', async () => {
  const module = await updateModule();
  assert.equal(module.FEED_MAX_BYTES, 1024 * 1024);
  assert.equal(module.FEED_TIMEOUT_MS, 10_000);
  const wallStarted = process.hrtime.bigint();
  await withFeedServer((_request, response) => {
    response.end('x'.repeat(module.FEED_MAX_BYTES + 1));
  }, async (baseUrl) => {
    await assert.rejects(module.readReleaseFeed({ url: `${baseUrl}/releases.json` }), /exceeds.*bytes/i);
  });
  const clock = new ManualClock();
  let started!: () => void;
  const requestStarted = new Promise<void>((resolve) => { started = resolve; });
  await withFeedServer((_request, _response) => started(), async (baseUrl) => {
    const pending = module.readReleaseFeed({ url: `${baseUrl}/releases.json`, clock });
    await requestStarted;
    clock.advanceBy(module.FEED_TIMEOUT_MS + 1);
    await assert.rejects(pending, /exceeded.*ms/i);
  });
  const wallMilliseconds = Number(process.hrtime.bigint() - wallStarted) / 1_000_000;
  assert.ok(wallMilliseconds < 1_000, `deadline path took ${wallMilliseconds.toFixed(1)} ms`);
});

test('the feed check is on by default (UC1), loopback-only, and makes zero requests when the caller turns it off', async () => {
  const module = await updateModule();
  // UC1: with no enabled option given, a check reaches the feed (read by behaviour, never by the switch constant).
  await withFeedServer((_request, response) => response.end('{}'), async (baseUrl, requests) => {
    await module.checkForUpdate({ currentVersion: '0.1.0', environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl } });
    assert.equal(requests(), 1, 'UC1: a check with the default switch made no feed request');
  });
  assert.equal(module.RELEASE_FEED_URL, 'https://aiplanaudit.app/releases.json');
  assert.throws(() => module.releaseFeedUrl({ AIPLANAUDIT_TEST_FEED_BASE_URL: 'https://example.invalid' }),
    /feed.*override/i);
  await withFeedServer((_request, response) => response.end('{}'), async (baseUrl, requests) => {
    assert.equal(module.releaseFeedUrl({ AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl }), `${baseUrl}/releases.json`);
    const result = await module.checkForUpdate({ currentVersion: '0.1.0', enabled: false,
      environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl } });
    assert.equal(result.status, 'disabled');
    assert.equal(result.exitCode, 0);
    assert.equal(requests(), 0);
  });
});

test('feed test override accepts numeric loopback only and refuses invalid values', async () => {
  const module = await updateModule();
  const ipv6Base = 'http://[::1]:47901';
  assert.equal(module.releaseFeedUrl({ AIPLANAUDIT_TEST_FEED_BASE_URL: ipv6Base }), `${ipv6Base}/releases.json`);
  for (const baseUrl of [
    'https://127.0.0.1:47901',
    'http://example.invalid',
    'http://localhost:47901',
  ]) {
    assert.throws(() => module.releaseFeedUrl({ AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl }), /feed.*override/i);
  }
});

test('loopback feed reports older and newer versions and classifies failures', async () => {
  const module = await updateModule();
  const older = await readFile(path.join(fixtures, 'older.json'), 'utf8');
  const newer = await readFile(path.join(fixtures, 'newer.json'), 'utf8');
  await withFeedServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(request.url?.includes('older') ? older : request.url?.includes('bad') ? '{}' : newer);
  }, async (baseUrl) => {
    const oldResult = await module.checkForUpdate({ currentVersion: '0.1.0', enabled: true,
      environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: `${baseUrl}/older` } });
    assert.equal(oldResult.status, 'current');
    const newResult = await module.checkForUpdate({ currentVersion: '0.1.0', enabled: true,
      environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl } });
    assert.equal(newResult.status, 'newer');
    assert.equal(newResult.feed?.version, '0.2.0');
  });
  await withFeedServer((_request, response) => response.end('{}'), async (baseUrl) => {
    const refused = await module.checkForUpdate({ currentVersion: '0.1.0', enabled: true,
      environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl } });
    assert.equal(refused.status, 'refused');
    assert.equal(refused.exitCode, 2);
  });
  const unreachable = await module.checkForUpdate({ currentVersion: '0.1.0', enabled: true,
    environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: 'http://127.0.0.1:1' } });
  assert.equal(unreachable.status, 'unreachable');
  assert.equal(unreachable.exitCode, 3);
});

test('newer release requiring a newer Node is not reported as a usable update', async () => {
  const module = await updateModule();
  const feed = JSON.parse(await readFile(path.join(fixtures, 'newer.json'), 'utf8')) as ReleaseFeed;
  feed.minNode = '99.0.0';
  await withFeedServer((_request, response) => response.end(JSON.stringify(feed)), async (baseUrl) => {
    const result = await module.checkForUpdate({ currentVersion: '0.1.0', enabled: true,
      environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl } });
    assert.equal(result.status, 'requiresNewerNode');
    assert.match(result.detail, /requires Node 99\.0\.0/);
  });
});

test('release feed refuses redirects without requesting the redirect target', async () => {
  const module = await updateModule();
  const newer = await readFile(path.join(fixtures, 'newer.json'), 'utf8');
  await withFeedServer((_request, response) => response.end(newer), async (targetBaseUrl, targetRequests) => {
    await withFeedServer((_request, response) => {
      response.writeHead(302, { location: `${targetBaseUrl}/releases.json` });
      response.end();
    }, async (redirectBaseUrl) => {
      const result = await module.checkForUpdate({ currentVersion: '0.1.0', enabled: true,
        environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: redirectBaseUrl } });
      assert.equal(result.status, 'refused');
      assert.equal(result.exitCode, 2);
      assert.equal(targetRequests(), 0);
    });
  });
});

test('reader upgrade streams eligible raw events and marks a planted envelope converted', async () => {
  await withTempFolder(async (root) => {
    const module = await updateModule();
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const envelope = {
        type: 'assistant', sessionId: 'synthetic-reparse-session', timestamp: '2026-11-16T09:00:00.000Z',
        version: '2.1.325', requestId: 'synthetic-reparse-request',
        message: { id: 'synthetic-reparse-message', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [], usage: { input_tokens: 13, output_tokens: 5 } },
      };
      store.insertRawEvent({ vendor: 'claude', sourceFile: 'synthetic-source-hash', sourceOffset: 12,
        sniffedVersion: '2.1.325', readerVersion: 'claude-2', eventKind: 'assistant', becameRecord: false,
        envelope: JSON.stringify(envelope) });
      let fullRawReads = 0;
      const guardedStore: Store = { ...store, rawEvents() {
        fullRawReads += 1;
        throw new Error('full raw events read');
      } };
      assert.deepEqual(module.rawEventsForManifest(guardedStore, { claude: 'claude-3', codex: 'codex-2' }), [{
        vendor: 'claude', count: 1, fromReaderVersions: ['claude-2'], targetReaderVersion: 'claude-3',
      }]);
      const result = await module.reparseRawEvents(guardedStore, { claude: 'claude-3', codex: 'codex-2' });
      assert.deepEqual(result, { attempted: 1, eventsConverted: 1, recordsAdded: 1, recordsUpdated: 0, remaining: 0 });
      assert.equal(fullRawReads, 0);
      assert.equal(store.records()[0]?.readerVersion, 'claude-3');
      assert.equal(Boolean(store.rawEvents()[0]?.becameRecord), true);
      assert.equal(store.rawEvents()[0]?.readerVersion, 'claude-3');
    } finally { await store.close(); }
  });
});

test('Codex raw reparse follows scanner selection and session identity', async () => {
  await withTempFolder(async (root) => {
    const module = await updateModule();
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const sourceFile = 'synthetic-codex-source';
      const sessionId = 'synthetic-codex-session';
      const totalUsage = {
        input_tokens: 1_000,
        cached_input_tokens: 200,
        cache_write_input_tokens: 0,
        output_tokens: 120,
        reasoning_output_tokens: 20,
        total_tokens: 1_120,
      };
      store.insertRawEvent({ vendor: 'codex', sourceFile, sourceOffset: 0,
        sniffedVersion: '0.166.0', readerVersion: 'codex-1', eventKind: 'session_meta', becameRecord: false,
        envelope: JSON.stringify({ type: 'session_meta', payloadType: null, timestamp: '2026-11-16T09:00:00.000Z', sessionId }) });
      store.insertRawEvent({ vendor: 'codex', sourceFile, sourceOffset: 100,
        sniffedVersion: '0.166.0', readerVersion: 'codex-1', eventKind: 'token_usage_record', becameRecord: true,
        envelope: JSON.stringify({ type: 'token_usage_record', payloadType: null, timestamp: '2026-11-16T09:01:00.000Z',
          responseId: 'synthetic-codex-response', usage: totalUsage }) });
      store.insertRawEvent({ vendor: 'codex', sourceFile, sourceOffset: 200,
        sniffedVersion: '0.166.0', readerVersion: 'codex-1', eventKind: 'event_msg/token_count', becameRecord: false,
        envelope: JSON.stringify({ type: 'event_msg', payloadType: 'token_count', timestamp: '2026-11-16T09:01:01.000Z',
          totalUsage, lastUsage: totalUsage }) });
      store.insertRecord({
        id: 'codex:response:synthetic-codex-response', vendor: 'codex', machineId: store.machineId, accountId: null,
        sessionId, parentSessionId: null, projectKey: null, model: null, tier: 'standard', inputTokens: 800,
        outputTokens: 120, cacheReadTokens: 200, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 20,
        at: '2026-11-16T09:01:00.000Z', localDay: '2026-11-16', readerVersion: 'codex-1', sourceFile, sourceOffset: 100,
      });

      const totals = () => store.records().reduce((summary, record) => ({
        records: summary.records + 1,
        inputTokens: summary.inputTokens + record.inputTokens + record.cacheReadTokens,
        outputTokens: summary.outputTokens + record.outputTokens,
      }), { records: 0, inputTokens: 0, outputTokens: 0 });
      const before = totals();
      await module.reparseRawEvents(store, { claude: 'claude-3', codex: 'codex-2' });
      assert.deepEqual(totals(), before);
      assert.equal(store.records().some((record) => record.sessionId === 'unknown'), false);

      const cumulativeSource = 'synthetic-codex-cumulative-source';
      const cumulativeSession = 'synthetic-codex-cumulative-session';
      store.insertRawEvent({ vendor: 'codex', sourceFile: cumulativeSource, sourceOffset: 0,
        sniffedVersion: '0.165.0', readerVersion: 'codex-1', eventKind: 'session_meta', becameRecord: false,
        envelope: JSON.stringify({ type: 'session_meta', payloadType: null, timestamp: '2026-11-16T10:00:00.000Z',
          sessionId: cumulativeSession }) });
      store.insertRawEvent({ vendor: 'codex', sourceFile: cumulativeSource, sourceOffset: 100,
        sniffedVersion: '0.165.0', readerVersion: 'codex-1', eventKind: 'event_msg/token_count', becameRecord: false,
        envelope: JSON.stringify({ type: 'event_msg', payloadType: 'token_count', timestamp: '2026-11-16T10:01:00.000Z',
          totalUsage, lastUsage: totalUsage }) });
      await module.reparseRawEvents(store, { claude: 'claude-3', codex: 'codex-2' });
      const cumulative = store.records().find((record) => record.sourceFile === cumulativeSource);
      assert.equal(cumulative?.sessionId, cumulativeSession);
      assert.equal(cumulative?.id, `codex:delta:${cumulativeSession}:${hashValue(JSON.stringify(totalUsage))}`);
    } finally { await store.close(); }
  });
});

test('daily check uses atomic state and runs at most once per interval', async () => {
  await withTempFolder(async (root) => {
    const module = await updateModule();
    assert.equal(module.UPDATE_CHECK_INTERVAL_MS, 24 * 60 * 60 * 1000);
    const storeOverride = path.join(root, 'store');
    const clock = new ManualClock(Date.parse('2026-11-16T08:00:00.000Z'));
    const newer = await readFile(path.join(fixtures, 'newer.json'), 'utf8');
    await withFeedServer((_request, response) => response.end(newer), async (baseUrl, requests) => {
      const options = { storeOverride, currentVersion: '0.1.0', enabled: true,
        environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl }, clock };
      const first = await module.maybeRunDailyUpdateCheck(options);
      assert.equal(first.status, 'newer');
      assert.equal(first.checked, true);
      assert.equal(first.newerVersion, '0.2.0');
      assert.equal(requests(), 1);
      const state = JSON.parse(await readFile(module.updateCheckStatePath(storeOverride), 'utf8')) as { checkedAt: string };
      assert.equal(state.checkedAt, '2026-11-16T08:00:00.000Z');
      assert.equal((await module.maybeRunDailyUpdateCheck(options)).checked, false);
      assert.equal(requests(), 1);
      clock.advanceBy(module.UPDATE_CHECK_INTERVAL_MS);
      assert.equal((await module.maybeRunDailyUpdateCheck(options)).checked, true);
      assert.equal(requests(), 2);
    });
    const entries = await import('node:fs/promises').then(({ readdir }) => readdir(storeOverride));
    assert.deepEqual(entries.filter((name) => name.includes('.tmp-')), []);
  });
});

test('daily check treats a future state time as stale', async () => {
  await withTempFolder(async (root) => {
    const module = await updateModule();
    const storeOverride = path.join(root, 'store');
    const statePath = module.updateCheckStatePath(storeOverride);
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(statePath, `${JSON.stringify({
      schema: 'aiplanaudit.update-check-state.v1',
      checkedAt: '2026-11-17T08:00:00.000Z',
      version: null,
    })}\n`);
    const newer = await readFile(path.join(fixtures, 'newer.json'), 'utf8');
    await withFeedServer((_request, response) => response.end(newer), async (baseUrl, requests) => {
      const result = await module.maybeRunDailyUpdateCheck({
        storeOverride,
        currentVersion: '0.1.0',
        enabled: true,
        environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl },
        clock: new ManualClock(Date.parse('2026-11-16T08:00:00.000Z')),
      });
      assert.equal(result.checked, true);
      assert.equal(requests(), 1);
    });
  });
});

test('disabled daily check neither reads nor writes its state file', async () => {
  await withTempFolder(async (root) => {
    const module = await updateModule();
    const storeOverride = path.join(root, 'store');
    await withFeedServer((_request, response) => response.end('{}'), async (baseUrl, requests) => {
      const result = await module.maybeRunDailyUpdateCheck({ storeOverride, currentVersion: '0.1.0', enabled: false,
        environment: { AIPLANAUDIT_TEST_FEED_BASE_URL: baseUrl }, clock: new ManualClock() });
      assert.equal(result.status, 'disabled');
      assert.equal(result.checked, false);
      assert.equal(requests(), 0);
      await assert.rejects(access(module.updateCheckStatePath(storeOverride)));
    });
  });
});
