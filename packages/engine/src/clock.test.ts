import assert from 'node:assert/strict';
import test from 'node:test';
import { ManualClock } from './clock.js';

test('manual clock advances timers in deadline order and cancellation removes work', () => {
  const clock = new ManualClock(1_000);
  const calls: string[] = [];
  clock.setTimeout(() => calls.push('later'), 20);
  const cancelled = clock.setTimeout(() => calls.push('cancelled'), 10);
  clock.setTimeout(() => calls.push('first'), 10);
  cancelled.cancel();

  clock.advanceBy(10);
  assert.equal(clock.now(), 1_010);
  assert.deepEqual(calls, ['first']);
  clock.advanceBy(10);
  assert.deepEqual(calls, ['first', 'later']);
});

test('manual clock runs timers scheduled by a timer within the same advance', () => {
  const clock = new ManualClock();
  const calls: number[] = [];
  clock.setTimeout(() => {
    calls.push(clock.now());
    clock.setTimeout(() => calls.push(clock.now()), 5);
  }, 5);

  clock.advanceBy(10);
  assert.deepEqual(calls, [5, 10]);
});
