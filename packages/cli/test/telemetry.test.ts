import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { openStore, type StoreRecord } from '../../engine/src/store/index.js';
import { sendTelemetryQueue } from '../../engine/src/telemetry/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { sinkRequests, spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

function run(args: string[], root: string, extraEnvironment: NodeJS.ProcessEnv = {}) {
  const store = path.join(root, 'store');
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: spawnEnv({ ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex,
      AIPLANAUDIT_HOME: store, ...extraEnvironment }),
  });
}

async function installId(root: string): Promise<string> {
  const store = await openStore({ storeOverride: path.join(root, 'store'), readonly: true });
  try { return store.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'installId'")?.value ?? ''; }
  finally { await store.close(); }
}

test('telemetry structured help and manual expose all forms without writing', async () => {
  await withTempFolder(async (root) => {
    await mkdir(path.join(root, 'claude'));
    await mkdir(path.join(root, 'codex'));
    for (const args of [['telemetry', '--help'], ['help', 'telemetry']]) {
      const result = run(args, root);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /telemetry status/);
      assert.match(result.stdout, /telemetry show/);
      assert.match(result.stdout, /telemetry off/);
      assert.match(result.stdout, /telemetry on/);
    }
    await assert.rejects(access(path.join(root, 'store')));
  });
});

test('telemetry bare noun defaults to status and JSON is one document', async () => {
  await withTempFolder(async (root) => {
    const result = run(['telemetry', '--json'], root);
    assert.equal(result.status, 0, result.stderr);
    const document = JSON.parse(result.stdout) as { schema: string; choice: string; effective: string; queueCount: number };
    assert.equal(document.schema, 'aiplanaudit.telemetry-status.v1');
    assert.equal(document.choice, 'on');
    assert.equal(document.effective, 'on');
    assert.equal(document.queueCount, 1);
    assert.equal(result.stdout.trim().includes('\n'), false);
  });
});

test('telemetry show prints the exact allow-listed next payload', async () => {
  await withTempFolder(async (root) => {
    assert.equal(run(['telemetry', 'status'], root).status, 0);
    const shown = run(['telemetry', 'show', '--json'], root);
    assert.equal(shown.status, 0, shown.stderr);
    const payload = JSON.parse(shown.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload).sort(), [
      'calendarDay', 'cliVersion', 'daysHistoryHeld', 'installId', 'models', 'osFamily',
      'quotaExchangeRateBuckets', 'schema', 'vendorsPresent',
    ]);
    const table = run(['telemetry', 'show'], root);
    assert.equal(table.status, 0, table.stderr);
    assert.ok(table.stdout.startsWith('These are all documents your next send run would post, byte for byte, oldest day first, with today defined in UTC.\n'), table.stdout.slice(0, 120));
  });
});

test('telemetry show prints the queued payload that the sender receives', async () => {
  await withTempFolder(async (root) => {
    const storeOverride = path.join(root, 'store');
    const store = await openStore({ storeOverride });
    const record = (id: string, inputTokens: number, sourceOffset: number): StoreRecord => ({
      id, vendor: 'codex', machineId: store.machineId, accountId: null, sessionId: id,
      parentSessionId: null, projectKey: null, model: 'gpt-5', tier: 'standard', inputTokens,
      outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
      reasoningTokens: 0, at: '2026-11-16T00:00:00.000Z', localDay: '2026-11-16',
      readerVersion: 'synthetic-1', sourceFile: 'synthetic-telemetry', sourceOffset,
    });
    store.insertRecord(record('synthetic-before-edge', 9_999, 1));
    await store.close();

    assert.equal(run(['telemetry', 'status'], root).status, 0);
    const changed = await openStore({ storeOverride });
    changed.insertRecord({ ...record('synthetic-edge-crossing', 1, 2), machineId: changed.machineId });
    await changed.close();

    const shown = run(['telemetry', 'show', '--json'], root);
    assert.equal(shown.status, 0, shown.stderr);
    const shownPayload = JSON.parse(shown.stdout) as unknown;
    let receivedPayload: unknown;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        receivedPayload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        response.writeHead(204);
        response.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address() as AddressInfo;
      const sent = await sendTelemetryQueue({ storeOverride, enabled: true,
        environment: { AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: `http://127.0.0.1:${address.port}` } });
      assert.deepEqual(sent, { sent: 1, attempted: 1 });
      assert.deepEqual(shownPayload, receivedPayload);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

test('telemetry off clears the queue, persists choice and mints a new install id', async () => {
  await withTempFolder(async (root) => {
    assert.equal(run(['telemetry', 'status'], root).status, 0);
    const before = await installId(root);
    const off = run(['telemetry', 'off', '--json'], root);
    assert.equal(off.status, 0, off.stderr);
    const after = await installId(root);
    assert.notEqual(after, before);
    assert.equal((JSON.parse(off.stdout) as { queueCount: number }).queueCount, 0);
    const status = JSON.parse(run(['telemetry', 'status', '--json'], root).stdout) as { choice: string; effective: string };
    assert.deepEqual(status, { schema: 'aiplanaudit.telemetry-status.v1', choice: 'off', effective: 'off', reason: 'choice', queueCount: 0 });
    const queue = path.join(root, 'store', 'telemetry-queue.json');
    await assert.rejects(readFile(queue));
    const on = JSON.parse(run(['telemetry', 'on', '--json'], root).stdout) as { choice: string; effective: string; queueCount: number };
    assert.equal(on.choice, 'on');
    assert.equal(on.effective, 'on');
    assert.equal(on.queueCount, 1);
  });
});

test('telemetry environment opt-outs are kept as the off choice', async () => {
  await withTempFolder(async (root) => {
    for (const environment of [{ DO_NOT_TRACK: '1' }, { AIPLANAUDIT_TELEMETRY: 'off' }]) {
      const status = run(['telemetry', 'status', '--json'], root, environment);
      assert.equal(status.status, 0, status.stderr);
      const document = JSON.parse(status.stdout) as { choice: string; effective: string; reason: string };
      assert.equal(document.choice, 'off');
      assert.equal(document.effective, 'off');
      assert.match(document.reason, /environment/);
    }
  });
});

test('telemetry forms reject unknown flags with usage exit 1 and empty stdout', async () => {
  await withTempFolder(async (root) => {
    const result = run(['telemetry', 'show', '--future'], root);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /unknown flag/);
    await mkdir(path.join(root, 'store'), { recursive: true });
    await writeFile(path.join(root, 'store', 'telemetry-queue.json'), '{');
    const unreadable = run(['telemetry', 'status'], root);
    assert.equal(unreadable.status, 3);
    assert.equal(unreadable.stdout, '');
    assert.match(unreadable.stderr, /JSON/);
  });
});

test('TQ1: telemetry status keeps at most 31 queued snapshots, none older than 30 days, and sends nothing', async () => {
  await withTempFolder(async (root) => {
    // Days are UTC and relative to today, so the test holds on any date.
    const utcDay = (daysBefore: number): string => new Date(Date.now() - daysBefore * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const first = run(['telemetry', 'status', '--json'], root);
    assert.equal(first.status, 0, first.stderr);
    const queueFile = path.join(root, 'store', 'telemetry-queue.json');
    const seeded = JSON.parse(await readFile(queueFile, 'utf8')) as { schema: string; snapshots: Array<{ calendarDay: string; payload: Record<string, unknown> }> };
    const payload = seeded.snapshots[0]?.payload;
    assert.ok(payload);
    // 40 snapshots from 45 to 6 days ago: 15 of them older than 30 days.
    const days = Array.from({ length: 40 }, (_, index) => utcDay(45 - index));
    await writeFile(queueFile, `${JSON.stringify({ ...seeded, snapshots: days.map((calendarDay) => ({ calendarDay, payload: { ...payload, calendarDay } })) })}\n`);
    const before = await sinkRequests();
    const result = run(['telemetry', 'status', '--json'], root);
    assert.equal(result.status, 0, result.stderr);
    const document = JSON.parse(result.stdout) as { queueCount: number };
    assert.ok(document.queueCount <= 31, `queueCount ${document.queueCount}`);
    const queue = JSON.parse(await readFile(queueFile, 'utf8')) as { snapshots: Array<{ calendarDay: string }> };
    const oldest = utcDay(30);
    const stale = queue.snapshots.filter((snapshot) => snapshot.calendarDay < oldest).map((snapshot) => snapshot.calendarDay);
    assert.deepEqual(stale, [], 'the queue holds snapshots older than 30 days');
    assert.equal(await sinkRequests(), before);
  });
});
