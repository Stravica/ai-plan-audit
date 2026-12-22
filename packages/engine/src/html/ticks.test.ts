import assert from 'node:assert/strict';
import test from 'node:test';
import { compactNumber, rateTickValues } from './index.js';

test('compact tick numbers stay within four characters and round at each suffix edge', () => {
  const cases: Array<[number, string]> = [
    [0, '0'], [3.3333333333333335, '3.33'], [18.8, '18.8'], [37.6, '37.6'], [123.45, '123'], [850, '850'],
    [999.7, '1k'], [1_000, '1k'], [1_234, '1.2k'], [9_960, '10k'], [26_000, '26k'], [250_000, '250k'],
    [999_600, '1M'], [1_200_000, '1.2M'], [45_000_000, '45M'],
  ];
  for (const [value, shown] of cases) {
    assert.equal(compactNumber(value), shown, String(value));
    assert.ok(shown.length <= 4);
  }
});

test('rate ticks drop the half tick when it would sit closer than 14 units to its neighbours', () => {
  assert.deepEqual(rateTickValues(0), [0]);
  // Six units per value up to 24: a half tick under 14 units from each neighbour is left out.
  assert.deepEqual(rateTickValues(3.5), [0, 3.5]);
  assert.deepEqual(rateTickValues(5), [0, 2.5, 5]);
  assert.deepEqual(rateTickValues(37.6), [0, 18.8, 37.6]);
  assert.deepEqual(rateTickValues(500_000), [0, 250_000, 500_000]);
});
