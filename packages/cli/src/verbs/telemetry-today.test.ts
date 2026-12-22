// Code hygiene for the telemetry verb's own queue (builder's; bound to no criterion): what telemetry status queues for
// today is today's payload built as the send run builds it, never a copy of a queued day, and the verb never claims
// the send run's day. Also what show previews when a kept day and today are both due.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { openStore } from '../../../engine/src/store/index.js';
import { readTelemetryQueue } from '../../../engine/src/telemetry/index.js';
import { withTempFolder } from '../../../engine/src/test-helpers.js';
import { buildTodayTelemetrySnapshot, nextSendDocuments, telemetryCommand } from './telemetry.js';

const utcDay = (daysBefore: number): string => new Date(Date.now() - daysBefore * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function seedKeptDay(storeOverride: string, calendarDay: string): Promise<void> {
  const file = path.join(storeOverride, 'telemetry-queue.json');
  const queue = JSON.parse(await readFile(file, 'utf8')) as { schema: string; snapshots: Array<{ calendarDay: string; payload: Record<string, unknown> }> };
  const payload = queue.snapshots[0]?.payload;
  assert.ok(payload, 'telemetry status queued nothing to seed from');
  // A kept day whose figures differ from today's, so a copy of it is told apart from today's build.
  const kept = { ...payload, calendarDay, daysHistoryHeld: 999 };
  await writeFile(file, `${JSON.stringify({ ...queue, snapshots: [{ calendarDay, payload: kept }] })}\n`);
}

test('telemetry status queues today\'s UTC build beside a kept day, never a copy of it, and claims no send day', async () => {
  await withTempFolder(async (root) => {
    const storeOverride = path.join(root, 'store');
    await telemetryCommand('status', storeOverride, '0.1.0', {});
    await seedKeptDay(storeOverride, utcDay(2));
    await telemetryCommand('status', storeOverride, '0.1.0', {});
    const queue = await readTelemetryQueue(storeOverride);
    assert.deepEqual(queue.snapshots.map((snapshot) => snapshot.calendarDay), [utcDay(2), utcDay(0)]);
    const today = await buildTodayTelemetrySnapshot(storeOverride, '0.1.0');
    assert.equal(today.calendarDay, utcDay(0));
    assert.deepEqual(queue.snapshots[1]?.payload, today.payload);
    assert.notEqual(queue.snapshots[1]?.payload.daysHistoryHeld, 999);
    const store = await openStore({ storeOverride, readonly: true });
    try {
      const claimed = store.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'telemetryOrdinaryVerbDay'");
      assert.equal(claimed, undefined, 'the telemetry verb claimed the send run\'s day');
    } finally { await store.close(); }
  });
});

test('telemetry show previews the kept day then today, as posted, and prints one document as a bare object', async () => {
  await withTempFolder(async (root) => {
    const storeOverride = path.join(root, 'store');
    const single = await telemetryCommand('show', storeOverride, '0.1.0', {});
    assert.equal(Array.isArray(single.document), false);
    assert.equal(single.document.schema, 'aiplanaudit.telemetry.v1');
    await telemetryCommand('status', storeOverride, '0.1.0', {});
    await seedKeptDay(storeOverride, utcDay(2));
    const documents = await nextSendDocuments(storeOverride, '0.1.0');
    assert.deepEqual(documents.map((document) => document.calendarDay), [utcDay(2), utcDay(0)]);
    assert.equal(documents[0]?.daysHistoryHeld, 999);
    const shown = await telemetryCommand('show', storeOverride, '0.1.0', {});
    assert.deepEqual(shown.document, documents);
    // show never queues: the queue still holds only the kept day.
    assert.deepEqual((await readTelemetryQueue(storeOverride)).snapshots.map((snapshot) => snapshot.calendarDay), [utcDay(2)]);
  });
});
