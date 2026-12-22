import assert from 'node:assert/strict';
import test from 'node:test';
import { capTelemetrySnapshots } from './index.js';

const day = (now: number, daysBefore: number): string =>
  new Date(now - daysBefore * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

test('the queue cap keeps day 30 before today, drops day 31, and sorts by day', () => {
  const now = Date.parse('2026-12-15T23:59:00.000Z');
  const kept = capTelemetrySnapshots([day(now, 31), day(now, 0), day(now, 30)].map((calendarDay) => ({ calendarDay })), now);
  assert.deepEqual(kept.map((item) => item.calendarDay), ['2026-11-15', '2026-12-15']);
});

test('the queue cap keeps the newest 31 snapshots', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const days = Array.from({ length: 31 }, (_, index) => day(now, index)).concat(day(now, -1));
  const kept = capTelemetrySnapshots(days.map((calendarDay) => ({ calendarDay })), now);
  assert.equal(kept.length, 31);
  assert.equal(kept[0]?.calendarDay, day(now, 29));
  assert.equal(kept.at(-1)?.calendarDay, day(now, -1));
});
