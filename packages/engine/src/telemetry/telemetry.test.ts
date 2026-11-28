import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { ManualClock } from '../clock.js';
import { makeQuotaObservation } from '../quota/index.js';
import { openStore, type Store } from '../store/index.js';
import { withTempFolder } from '../test-helpers.js';

interface TelemetryPayload {
  schema: string;
  installId: string;
  calendarDay: string;
  cliVersion: string;
  osFamily: string;
  vendorsPresent: string[];
  models: unknown[];
  quotaExchangeRateBuckets: Array<{
    vendor: string; windowLabel: string; model: string | null; tokensPerPercentBucket: string;
  }>;
  daysHistoryHeld: number;
}

interface TelemetryModule {
  TELEMETRY_SEND_ENABLED: boolean;
  TELEMETRY_ENDPOINT: string;
  telemetryFields: ReadonlyArray<{ key: string }>;
  tokenBucket(value: number): string;
  usdBucket(value: number): string;
  exchangeRateBucket(value: number): string;
  buildTelemetryPayload(store: Store, options: {
    cliVersion: string;
    osFamily: string;
    clock: ManualClock;
    timeZone?: string;
  }): TelemetryPayload;
  ensureInstallId(storeOverride: string): Promise<string>;
  telemetryCalendarDay(clock: ManualClock, timeZone?: string): string;
  queueTelemetrySnapshot(storeOverride: string, payload: TelemetryPayload, calendarDay?: string): Promise<boolean>;
  readTelemetryQueue(storeOverride: string): Promise<{ snapshots: Array<{ calendarDay: string; payload: TelemetryPayload }> }>;
  readTelemetryChoice(storeOverride: string): Promise<{ enabled: boolean }>;
  setTelemetryChoice(storeOverride: string, enabled: boolean): Promise<void>;
  maybeSendDailyTelemetry(options: {
    storeOverride: string;
    cliVersion: string;
    enabled: boolean;
    environment: NodeJS.ProcessEnv;
    clock: ManualClock;
  }): Promise<{ queued: boolean; sent: number; attempted: number }>;
  sendTelemetryQueue(options: {
    storeOverride: string;
    enabled: boolean;
    environment?: NodeJS.ProcessEnv;
  }): Promise<{ sent: number; attempted: number }>;
}

async function telemetry(): Promise<TelemetryModule> {
  const modulePath: string = './index.js';
  return import(modulePath) as Promise<TelemetryModule>;
}

async function withCounter(run: (baseUrl: string, requests: () => number) => Promise<void>): Promise<void> {
  let count = 0;
  const server = createServer((_request, response) => {
    count += 1;
    response.writeHead(204);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, () => count);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function withRequestBodies(run: (baseUrl: string, bodies: unknown[]) => Promise<void>): Promise<void> {
  const bodies: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(204);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, bodies);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('telemetry field table and bucket edges are one exact allow-list', async () => {
  const module = await telemetry();
  assert.deepEqual(module.telemetryFields.map((field) => field.key), [
    'schema', 'installId', 'calendarDay', 'cliVersion', 'osFamily', 'vendorsPresent', 'models',
    'quotaExchangeRateBuckets', 'daysHistoryHeld',
  ]);
  assert.deepEqual([0, 9_999, 10_000, 99_999, 100_000, 999_999, 1_000_000, 9_999_999, 10_000_000]
    .map(module.tokenBucket), ['<10k', '<10k', '10k-100k', '10k-100k', '100k-1m', '100k-1m', '1m-10m', '1m-10m', '10m+']);
  assert.deepEqual([0, 999_999, 1_000_000, 10_000_000, 50_000_000, 200_000_000, 1_000_000_000]
    .map(module.usdBucket), ['<1', '<1', '1-10', '10-50', '50-200', '200-1k', '1k+']);
  assert.equal(module.exchangeRateBucket(99_999), '10k-100k');
});

test('telemetry payload contains only documented fields and no clock time', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    const installId = await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride, readonly: true });
    try {
      const payload = module.buildTelemetryPayload(store, {
        cliVersion: '0.1.0', osFamily: 'linux', clock: new ManualClock(Date.parse('2026-11-16T12:34:56Z')), timeZone: 'UTC',
      });
      assert.deepEqual(Object.keys(payload).sort(), module.telemetryFields.map((field) => field.key).sort());
      assert.deepEqual(payload.models.map((row) => Object.keys(row as object).sort()), []);
      assert.deepEqual(payload.quotaExchangeRateBuckets.map((row) => Object.keys(row as object).sort()), []);
      assert.equal(payload.installId, installId);
      assert.equal(payload.calendarDay, '2026-11-16');
      assert.doesNotMatch(JSON.stringify(payload), /12:34|T12|sourceFile|project|session|prompt|response/);
      const fields = await readFile('docs/telemetry-fields.md', 'utf8');
      for (const field of module.telemetryFields) assert.match(fields, new RegExp('\\| `' + field.key + '` \\|'));
    } finally { await store.close(); }
  });
});

test('telemetry pages name the UTC calendar day the queue and payload use', async () => {
  assert.ok((await readFile('docs/telemetry-fields.md', 'utf8')).includes("Telemetry choice is on by default. With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Sending is off, so queued snapshots stay in `telemetry-queue.json` beside `store.db`. Run `telemetry show` to view the earliest queued snapshot, or a payload built from your store if the queue is empty. It does not queue or send a snapshot. `telemetry off` saves the off choice, clears queued snapshots and replaces the random install id."));
  assert.match(await readFile('docs/privacy.md', 'utf8'), /queue at most one snapshot per UTC calendar day\. Other commands do not queue snapshots in this build\./);
  assert.match(await readFile('README.md', 'utf8'), /can queue at most one snapshot per UTC calendar day\. Sending is off in this build\./);
});

test('privacy page says an environment opt-out keeps telemetry off while set and a telemetry command saves off', async () => {
  assert.ok((await readFile('docs/privacy.md', 'utf8')).includes("Telemetry choice is on by default. Sending is off in this build because `TELEMETRY_SEND_ENABLED` is false. No flag, environment variable or file can enable sending.\n\nWith the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Queued snapshots stay in `telemetry-queue.json` beside the store. Run `telemetry show` to view the earliest queued snapshot. If the queue is empty, it shows a payload built from your store. It does not queue or send a snapshot.\n\n`telemetry-choice.json` holds your saved on or off choice. `telemetry on` and `telemetry off` write this file. `telemetry off` saves the off choice, clears the queue and replaces the random install id.\n\nWith `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice in `telemetry-choice.json`. Setting either variable leaves queued snapshots in place. Other commands do not save the off choice. After you unset the variable, the choice stays off until you run `telemetry on`."));
});

test('telemetry payload combines identifying model strings into one other row per vendor', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride });
    const models = [
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/synthetic-profile',
      'provider/synthetic-model',
      'gpt-6-sol',
    ];
    try {
      for (const [modelIndex, model] of models.entries()) {
        for (const [weekIndex, day] of ['2026-10-19', '2026-10-26'].entries()) {
          const accountId = `synthetic-account-${modelIndex}`;
          for (const [hour, usedPercent] of [[10, 10], [12, 20]] as const) {
            store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
              accountId, windowLabel: '5h', windowMinutes: 300, usedPercent,
              resetsAt: `${day}T20:00:00.000Z`, observedAt: `${day}T${hour}:00:00.000Z`,
              scope: 'all-models', source: 'rollout' }));
          }
          const at = `${day}T11:00:00.000Z`;
          store.insertRecord({ id: `synthetic-record-${modelIndex}-${weekIndex}`, vendor: 'codex', machineId: store.machineId,
            accountId, sessionId: `synthetic-session-${modelIndex}-${weekIndex}`, parentSessionId: null,
            projectKey: null, model, tier: 'standard', inputTokens: 60_000, outputTokens: 0,
            cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at,
            localDay: day, readerVersion: 'synthetic-1', sourceFile: 'synthetic-telemetry',
            sourceOffset: modelIndex * 10 + weekIndex });
        }
      }
      const payload = module.buildTelemetryPayload(store, { cliVersion: '0.1.0', osFamily: 'linux',
        clock: new ManualClock(Date.parse('2026-11-16T00:00:00.000Z')), timeZone: 'UTC' });
      assert.deepEqual(payload.models, [
        { vendor: 'codex', model: 'gpt-6-sol', tokenBucket: '100k-1m', apiUsdBucket: '<1' },
        { vendor: 'codex', model: 'other', tokenBucket: '100k-1m', apiUsdBucket: null },
      ]);
      assert.deepEqual(payload.quotaExchangeRateBuckets.filter((row) => row.model !== null), [
        { vendor: 'codex', windowLabel: '5h', model: 'gpt-6-sol', tokensPerPercentBucket: '<10k' },
        { vendor: 'codex', windowLabel: '5h', model: 'other', tokensPerPercentBucket: '10k-100k' },
      ]);
      assert.doesNotMatch(JSON.stringify(payload), /123456789012|provider\/synthetic-model/);
    } finally { await store.close(); }
  });
});

test('telemetry quota rates have one median bucket per vendor window and model', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride });
    const addWeek = (day: string, offset: number, tokens: number): void => {
      for (const [hour, usedPercent] of [[10, 10], [12, 20]] as const) {
        store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: store.machineId,
          accountId: 'synthetic-account', windowLabel: '5h', windowMinutes: 300, usedPercent,
          resetsAt: `${day}T20:00:00.000Z`, observedAt: `${day}T${hour}:00:00.000Z`,
          scope: 'all-models', source: 'rollout' }));
      }
      const at = `${day}T11:00:00.000Z`;
      store.insertRecord({ id: `synthetic-record-${offset}`, vendor: 'codex', machineId: store.machineId,
        accountId: 'synthetic-account', sessionId: `synthetic-session-${offset}`, parentSessionId: null,
        projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens: tokens, outputTokens: 0,
        cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at,
        localDay: day, readerVersion: 'synthetic-1', sourceFile: 'synthetic-telemetry', sourceOffset: offset });
    };
    try {
      addWeek('2026-10-19', 1, 90_000);
      addWeek('2026-10-26', 2, 110_000);
      const options = { cliVersion: '0.1.0', osFamily: 'linux',
        clock: new ManualClock(Date.parse('2026-11-16T00:00:00.000Z')), timeZone: 'UTC' };
      const first = module.buildTelemetryPayload(store, options).quotaExchangeRateBuckets;
      assert.equal(first.length, 2);
      assert.equal(new Set(first.map((row) => JSON.stringify([row.vendor, row.windowLabel, row.model]))).size, 2);
      assert.deepEqual(first.map((row) => row.tokensPerPercentBucket), ['10k-100k', '10k-100k']);
      addWeek('2026-11-02', 3, 900_000);
      const withAnotherWeek = module.buildTelemetryPayload(store, options).quotaExchangeRateBuckets;
      assert.equal(withAnotherWeek.length, first.length);
      assert.equal(new Set(withAnotherWeek.map((row) => JSON.stringify([row.vendor, row.windowLabel, row.model]))).size, 2);
      assert.deepEqual(withAnotherWeek.map((row) => row.tokensPerPercentBucket), ['10k-100k', '10k-100k']);
    } finally { await store.close(); }
  });
});

test('telemetry payload streams the four-week fixture without a full record read', async () => {
  await withTempFolder(async (root) => {
    const config = path.join(root, 'config');
    const codex = path.join(root, 'codex-empty');
    const audit = path.join(root, 'audit');
    const storeOverride = path.join(root, 'store');
    await Promise.all([mkdir(config), mkdir(codex), mkdir(audit)]);
    const built = spawnSync(process.execPath, ['scripts/build-four-week-fixture.mjs', storeOverride], {
      encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config,
        CODEX_HOME: codex, AIPLANAUDIT_HOME: audit },
    });
    assert.equal(built.status, 0, built.stderr);
    const module = await telemetry();
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride, readonly: true });
    try {
      const options = { cliVersion: '0.1.0', osFamily: 'linux',
        clock: new ManualClock(Date.parse('2026-10-30T23:59:59.999Z')), timeZone: 'UTC' };
      const expected = module.buildTelemetryPayload(store, options);
      const wrapped: Store = { ...store, records: () => { throw new Error('full records read'); } };
      assert.deepEqual(module.buildTelemetryPayload(wrapped, options), expected);
    } finally { await store.close(); }
  });
});

test('telemetry queue keeps at most one snapshot per local calendar day across clock changes', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride, readonly: true });
    try {
      const clock = new ManualClock(Date.parse('2026-11-01T05:30:00Z'));
      const first = module.buildTelemetryPayload(store, { cliVersion: '0.1.0', osFamily: 'linux', clock, timeZone: 'America/New_York' });
      assert.equal(await module.queueTelemetrySnapshot(storeOverride, first,
        module.telemetryCalendarDay(clock, 'America/New_York')), true);
      clock.advanceBy(60 * 60 * 1000);
      const repeatedHour = module.buildTelemetryPayload(store, { cliVersion: '0.1.0', osFamily: 'linux', clock, timeZone: 'America/New_York' });
      assert.equal(await module.queueTelemetrySnapshot(storeOverride, repeatedHour,
        module.telemetryCalendarDay(clock, 'America/New_York')), false);
      clock.advanceBy(23 * 60 * 60 * 1000);
      const midnight = module.buildTelemetryPayload(store, { cliVersion: '0.1.0', osFamily: 'linux', clock, timeZone: 'America/New_York' });
      assert.equal(await module.queueTelemetrySnapshot(storeOverride, midnight,
        module.telemetryCalendarDay(clock, 'America/New_York')), true);
      assert.deepEqual((await module.readTelemetryQueue(storeOverride)).snapshots.map((snapshot) => snapshot.calendarDay), ['2026-11-01', '2026-11-02']);
    } finally { await store.close(); }
  });
});

test('telemetry sender sends a queued snapshot with its UTC calendar day', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride, readonly: true });
    const clock = new ManualClock(Date.parse('2026-11-16T23:30:00.000Z'));
    try {
      const payload = module.buildTelemetryPayload(store, {
        cliVersion: '0.1.0', osFamily: 'linux', clock, timeZone: 'UTC',
      });
      const calendarDay = module.telemetryCalendarDay(clock, 'UTC');
      assert.equal(await module.queueTelemetrySnapshot(storeOverride, payload, calendarDay), true);
    } finally { await store.close(); }
    await withRequestBodies(async (baseUrl, bodies) => {
      assert.deepEqual(await module.sendTelemetryQueue({
        storeOverride, enabled: true,
        environment: { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl },
      }), { sent: 1, attempted: 1 });
      assert.equal((bodies[0] as { calendarDay?: string }).calendarDay, '2026-11-16');
    });
  });
});

test('ordinary verbs queue and send once per UTC day while switches and opt-outs stay inert', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    assert.equal(typeof module.maybeSendDailyTelemetry, 'function');
    const clock = new ManualClock(Date.parse('2026-11-16T23:30:00.000Z'));
    await withRequestBodies(async (baseUrl, bodies) => {
      const environment = {
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        CODEX_HOME: path.join(root, 'codex'),
        AIPLANAUDIT_HOME: path.join(root, 'audit'),
        XDG_CONFIG_HOME: path.join(root, 'xdg'),
        AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl,
      };
      const call = (storeOverride: string, enabled: boolean, extraEnvironment: NodeJS.ProcessEnv = {}) =>
        module.maybeSendDailyTelemetry({ storeOverride, cliVersion: '0.1.0', enabled,
          environment: { ...environment, ...extraEnvironment }, clock });

      assert.deepEqual(await call(path.join(root, 'disabled'), false), { queued: false, sent: 0, attempted: 0 });
      const active = path.join(root, 'active');
      assert.deepEqual(await call(active, true), { queued: true, sent: 1, attempted: 1 });
      assert.deepEqual(await call(active, true), { queued: false, sent: 0, attempted: 0 });
      assert.equal(bodies.length, 1);
      assert.equal((bodies[0] as { calendarDay?: string }).calendarDay, '2026-11-16');
      clock.advanceBy(24 * 60 * 60 * 1000);
      assert.deepEqual(await call(active, true), { queued: true, sent: 1, attempted: 1 });
      assert.equal(bodies.length, 2);
      assert.equal((bodies[1] as { calendarDay?: string }).calendarDay, '2026-11-17');

      for (const [name, optOut] of [
        ['do-not-track', { DO_NOT_TRACK: '1' }],
        ['environment-off', { AIPLANAUDIT_TELEMETRY: 'off' }],
      ] as const) {
        const storeOverride = path.join(root, name);
        assert.deepEqual(await call(storeOverride, true, optOut), { queued: false, sent: 0, attempted: 0 });
        assert.equal((await module.readTelemetryChoice(storeOverride)).enabled, false);
        assert.deepEqual((await module.readTelemetryQueue(storeOverride)).snapshots, []);
      }
      const storedOff = path.join(root, 'stored-off');
      await module.setTelemetryChoice(storedOff, false);
      assert.deepEqual(await call(storedOff, true), { queued: false, sent: 0, attempted: 0 });
      assert.deepEqual((await module.readTelemetryQueue(storedOff)).snapshots, []);
      assert.equal(bodies.length, 2);
    });
  });
});

test('telemetry queue drops a snapshot built with a superseded install id', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride, readonly: true });
    try {
      const payload = module.buildTelemetryPayload(store, {
        cliVersion: '0.1.0', osFamily: 'linux', clock: new ManualClock(Date.parse('2026-11-16T00:00:00Z')), timeZone: 'UTC',
      });
      payload.installId = 'synthetic-superseded-install-id';
      assert.equal(await module.queueTelemetrySnapshot(storeOverride, payload, '2026-11-16'), false);
      assert.deepEqual((await module.readTelemetryQueue(storeOverride)).snapshots, []);
    } finally { await store.close(); }
  });
});

test('telemetry switch, both environment opt-outs and stored off choice send zero requests', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    assert.equal(module.TELEMETRY_SEND_ENABLED, false);
    assert.equal(module.TELEMETRY_ENDPOINT, 'https://aiplanaudit.app/api/v1/aggregate');
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride, readonly: true });
    try {
      const payload = module.buildTelemetryPayload(store, {
        cliVersion: '0.1.0', osFamily: 'linux', clock: new ManualClock(Date.parse('2026-11-16T00:00:00Z')), timeZone: 'UTC',
      });
      await module.queueTelemetrySnapshot(storeOverride, payload, '2026-11-16');
    } finally { await store.close(); }
    await withCounter(async (baseUrl, requests) => {
      const environment = { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl };
      assert.deepEqual(await module.sendTelemetryQueue({ storeOverride, enabled: false, environment }), { sent: 0, attempted: 0 });
      assert.deepEqual(await module.sendTelemetryQueue({ storeOverride, enabled: true,
        environment: { ...environment, DO_NOT_TRACK: '1' } }), { sent: 0, attempted: 0 });
      assert.deepEqual(await module.sendTelemetryQueue({ storeOverride, enabled: true,
        environment: { ...environment, AIPLANAUDIT_TELEMETRY: 'off' } }), { sent: 0, attempted: 0 });
      await module.setTelemetryChoice(storeOverride, false);
      assert.deepEqual(await module.sendTelemetryQueue({ storeOverride, enabled: true, environment }), { sent: 0, attempted: 0 });
      assert.equal(requests(), 0);
      await module.setTelemetryChoice(storeOverride, true);
      assert.deepEqual(await module.sendTelemetryQueue({ storeOverride, enabled: true, environment }), { sent: 1, attempted: 1 });
      assert.equal(requests(), 1);
    });
  });
});

test('telemetry sender drops queued payloads outside the exact field table', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    const store = await openStore({ storeOverride, readonly: true });
    try {
      const payload = module.buildTelemetryPayload(store, {
        cliVersion: '0.1.0', osFamily: 'linux', clock: new ManualClock(Date.parse('2026-11-16T00:00:00Z')), timeZone: 'UTC',
      });
      payload.models.push({ vendor: 'codex', model: 'gpt-5', tokenBucket: '<10k', apiUsdBucket: '<1', extraNestedKey: true });
      (payload as TelemetryPayload & { extraTopLevelKey: boolean }).extraTopLevelKey = true;
      await module.queueTelemetrySnapshot(storeOverride, payload, '2026-11-16');
    } finally { await store.close(); }
    await withCounter(async (baseUrl, requests) => {
      assert.deepEqual(await module.sendTelemetryQueue({
        storeOverride, enabled: true,
        environment: { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl },
      }), { sent: 0, attempted: 0 });
      assert.equal(requests(), 0);
      assert.deepEqual((await module.readTelemetryQueue(storeOverride)).snapshots, []);
    });
  });
});

test('telemetry test endpoint override accepts HTTP numeric loopback without credentials only', async () => {
  await withTempFolder(async (root) => {
    const module = await telemetry();
    const storeOverride = path.join(root, 'store');
    await module.ensureInstallId(storeOverride);
    await withCounter(async (baseUrl, requests) => {
      const port = new URL(baseUrl).port;
      for (const refused of [
        `https://localhost:${port}`,
        `http://localhost:${port}`,
        `http://user:password@127.0.0.1:${port}`,
        `http://example.invalid:${port}`,
      ]) {
        await assert.rejects(module.sendTelemetryQueue({
          storeOverride, enabled: true,
          environment: { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: refused },
        }), /telemetry test endpoint/);
      }
      assert.deepEqual(await module.sendTelemetryQueue({
        storeOverride, enabled: true,
        environment: { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: baseUrl },
      }), { sent: 0, attempted: 0 });
      assert.deepEqual(await module.sendTelemetryQueue({
        storeOverride, enabled: true,
        environment: { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: `http://[::1]:${port}` },
      }), { sent: 0, attempted: 0 });
      assert.equal(requests(), 0);
    });
  });
});

test('privacy, data-sources and telemetry-fields pages carry the final copy-pass words', async () => {
  const cases: Array<[number, string, string]> = [
    [124, "docs/privacy.md", "HTML export embeds the filtered `aiplanaudit.report.v1` document. Visible tree labels use vendor and ISO week. The default form omits embedded session rows and machine ids. `--full-session-ids` retains every filtered session row and includes machine ids. Both forms exclude source paths, project keys, prompts and responses. Neither includes executable script or makes external requests. The report is computed on a read-only connection. Output is written to stdout in pieces, waiting when stdout cannot accept more. Afterwards, a short write stores the receipt. A failure to store the receipt produces a warning."],
    [125, "docs/privacy.md", "The aggregate telemetry payload contains only the fields listed in `docs/telemetry-fields.md`. These include the schema, a random resettable install id, the UTC calendar date, CLI version, operating system family and vendors present. Token counts and API-equivalent USD amounts are grouped into ranges for each vendor and model. Quota exchange rates are grouped into ranges for each reported series and model. `daysHistoryHeld` is the exact inclusive span of local calendar days held in the store. Plan names are absent because the readers do not store them. The payload excludes prompts, code, file and project names, branch names, keys, exact amounts, clock times and location data."],
    [126, "docs/privacy.md", "Telemetry choice is on by default. Sending is off in this build because `TELEMETRY_SEND_ENABLED` is false. No flag, environment variable or file can enable sending.\n\nWith the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Queued snapshots stay in `telemetry-queue.json` beside the store. Run `telemetry show` to view the earliest queued snapshot. If the queue is empty, it shows a payload built from your store. It does not queue or send a snapshot.\n\n`telemetry-choice.json` holds your saved on or off choice. `telemetry on` and `telemetry off` write this file. `telemetry off` saves the off choice, clears the queue and replaces the random install id.\n\nWith `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice in `telemetry-choice.json`. Setting either variable leaves queued snapshots in place. Other commands do not save the off choice. After you unset the variable, the choice stays off until you run `telemetry on`."],
    [127, "docs/privacy.md", "Update checks are off in this build because `FEED_CHECK_ENABLED` is false. No flag, environment variable or file can change that. The configured release feed address is `https://aiplanaudit.app/releases.json`. The feed reader accepts only release metadata and reader version names. `update`, `version --check` and `doctor` make no release feed request. The daily check does not run, and `update-check.json` is not written. Release feed test overrides must use HTTP with `127.0.0.1` or `[::1]`."],
    [128, "docs/privacy.md", "Re-parsing reads only the allowed fields in local raw event envelopes already stored. It cannot recover text dropped before the original write. Converted Claude Code and Codex envelopes are marked as converted. Converted Cursor envelopes are deleted.\n\nWhen tests enable the daily check, `update-check.json` beside the store records the check time. It also records the newer release version, if one exists. The file contains no usage, identity, path or vendor content."],
    [129, "docs/privacy.md", "The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. This build sends no aggregate data. The only live product network call is `prices --check`, when you run it. It reads the public LiteLLM model price JSON and models.dev API JSON to check prices. Neither response is stored. Each response is limited to 16 MiB and 25 seconds. Cursor is read from local files only, with no network call."],
    [131, "docs/data-sources.md", "Cursor token counts come from per-call lines in its local extension-host logs and are not billed figures. Each log time is local with no offset and is converted using the machine's zone rules when read. A coverage line names the earliest log date and warns when conversation history begins earlier. Conversation data alone produces no Cursor report rows. With that data alone, reports show a coverage note about sessions and models, with no token counts."],
    [132, "docs/data-sources.md", "Cursor data has one cache-write count without a duration. The reader stores it in the 5-minute cache-write field."],
    [133, "docs/data-sources.md", "Cursor conversation spans come from a copy of `state.vscdb`, its WAL and its shared-memory file. The reader keeps composer identifiers only as hashes. It reads conversation creation, update and checkpoint times, model names, context token totals, header times and user-turn times. Its database queries do not select message text, auth keys or the account email. The usage CSV import reads `User` cells to reject files with more than one user. It also reads `PR Author`, `Repo`, `PR Number`, `Cloud Agent ID` and `Automation ID` cells to count non-blank values. Those five columns contribute to the stored event hash. The values in these six columns are not stored as text."],
    [134, "docs/data-sources.md", "A log record joins a conversation only when its time falls inside exactly one conversation span. A record outside every span, or inside overlapping spans, uses its log window as the session. Joining does not change token totals."],
    [135, "docs/data-sources.md", "A Cursor usage CSV supplies billed figures from its first event through its last event. In unfiltered reports, those file events count inside that inclusive span. In those reports, local log records are kept and count only outside imported spans. Billed figures stay separate from API-equivalent value and are shown without a currency label."],
    [136, "docs/data-sources.md", "The CLI reads its own `store.db` for `report`, `reconcile`, `prices`, `receipt`, `export`, `telemetry`, `update`, `sources`, `doctor` and `version`. `AIPLANAUDIT_HOME` changes the data folder. `--store <dir>` overrides it for one run. `sources` reads distinct source versions without loading raw event rows.\n\n`scan` writes usage in one transaction. It reads existing record ids without loading record bodies. `update` retries raw event envelopes written by older readers under the store lock. Converted Claude Code and Codex envelopes are marked as converted. Converted Cursor envelopes are deleted.\n\n`import <file>` reads only the named JSON, NDJSON or CSV export and the store. It does not read vendor files or stdin. It validates every row before opening a writable store. Records and one import receipt are then merged in one transaction under the store lock.\n\nA report applies its window and filters on a read-only connection. It uses the same records for its receipt. A separate short write under the store lock then stores the receipt. Filtered JSON, CSV and NDJSON exports apply their filters in the query. They write rows as they are read, waiting when stdout cannot accept more.\n\nHTML export uses the same record filters. It reads quota observations locally and rate records only across the observation span. Drift is derived from those rates. A short write then stores the HTML receipt, with a warning if it fails. The visible tree shows at most 200 session rows. Embedded JSON omits session rows and machine ids by default. With `--full-session-ids`, the embedded JSON keeps every filtered session row and includes machine ids.\n\nTelemetry payload generation opens the store read-only. Creating the random install id in `meta` uses a short write under the store lock. That writable open can also create or migrate the store and write `machineId` and `firstRun`. `telemetry-choice.json` and `telemetry-queue.json` are beside the store. Neither file contains a clock time."],
    [137, "docs/data-sources.md", "The shipped price snapshot is local. The only live product network call is `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot."],
    [138, "docs/data-sources.md", "The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. Sending is off because `TELEMETRY_SEND_ENABLED` is false. The configured release feed is `https://aiplanaudit.app/releases.json`. Update checks are off because `FEED_CHECK_ENABLED` is false. No flag, environment variable or file can enable either. Test overrides for both endpoints must use loopback addresses.\n\nThe reader maintainer is separate from the installed CLI, which does not run it. Its workflow has no enabled schedule. The maintainer opens an issue only when a synthetic fixture exceeds its committed unknown-event baseline. It avoids duplicate issues by title. Outside the workflow, its issue endpoint must use HTTP with `127.0.0.1`."],
    [139, "docs/data-sources.md", "The reader maintainer does not capture Cursor's vendor version and reports it as `not-captured`. It checks Cursor's committed synthetic fixture only."],
    [140, "docs/data-sources.md", "`update`, `version --check` and `doctor` report that update checks are off without making a release feed request. The daily check does not run in this build. Tests can enable the feed reader. It accepts only `schema`, `version`, `date`, `minNode`, `notesUrl` and `adapters`. `notesUrl` must use HTTPS on the product domain. The `adapters` manifest covers Claude Code and Codex. It refuses bodies over 1 MiB and stops requests after 10 seconds. When tests enable the daily check, its state is written atomically to `update-check.json` beside the store. This happens at most once per 24 hours. Help, `--help`, bare `--version` and the statusline hook do not read or write this state."],
    [141, "docs/data-sources.md", "HTML export produces a local report file with embedded `aiplanaudit.report.v1` JSON, inline styles and inline brand artwork. It cannot be imported as usage records. Embedded JSON omits session rows and machine ids by default. `--full-session-ids` includes every filtered session row with session ids, and includes machine ids. The file has no executable script, external asset or network request. Subscription shows `-` with a `No data` note. Unrecorded reconciliation values show `No data`."],
    [142, "docs/telemetry-fields.md", "Telemetry choice is on by default. With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Sending is off, so queued snapshots stay in `telemetry-queue.json` beside `store.db`. Run `telemetry show` to view the earliest queued snapshot, or a payload built from your store if the queue is empty. It does not queue or send a snapshot. `telemetry off` saves the off choice, clears queued snapshots and replaces the random install id."],
    [143, "docs/telemetry-fields.md", "| JSON key | Value |\n| --- | --- |\n| `schema` | `aiplanaudit.telemetry.v1` |\n| `installId` | A random resettable install id from the store `meta` table |\n| `calendarDay` | The snapshot UTC calendar date in `YYYY-MM-DD` form, with no time |\n| `cliVersion` | The AI Plan Audit CLI version |\n| `osFamily` | The operating system family |\n| `vendorsPresent` | Sorted vendor names represented in the store |\n| `models` | Token and API-equivalent USD ranges for each vendor and model. Model names are kept if listed in the shipped price snapshot or matching `[a-z0-9.-]{1,64}`. Other names use `other`. Missing models use `unknown`. USD is `null` if any row is unpriced. |\n| `quotaExchangeRateBuckets` | A tokens-per-percent range for each reported quota series and model |\n| `daysHistoryHeld` | The exact inclusive span of local calendar days held in the store, using your machine's time zone |"],
    [144, "docs/telemetry-fields.md", "The queue keeps `calendarDay` beside each payload to enforce the limit of one snapshot per UTC calendar day. The queue contains no clock time. Nothing is sent in this build."],
  ];
  for (const [n, file, text] of cases) assert.ok((await readFile(file, 'utf8')).includes(`${text}\n`), `#${n} ${file}: ${text.slice(0, 60)}`);
});
