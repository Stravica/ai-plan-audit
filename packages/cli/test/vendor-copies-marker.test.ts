import assert from 'node:assert/strict';
import { readdirSync, statSync, utimesSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test, { mock } from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { startVendorCopy, VENDOR_COPIES_FOLDER, VENDOR_COPY_RUN_MARKER } from '../../engine/src/store/copies.js';

// The live run refreshes its marker every 30 seconds so a sweep never takes it for a dead run. A fake clock drives
// the refresh: no real waiting.
test('a live copy run refreshes its marker every 30 seconds and stops when released', async () => {
  await withTempFolder(async (root) => {
    const data = path.join(root, 'data');
    await mkdir(data);
    const start = Date.parse('2026-01-05T09:00:00.000Z');
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: start });
    try {
      const run = await startVendorCopy(data);
      const [name] = readdirSync(path.join(data, VENDOR_COPIES_FOLDER));
      assert.ok(name);
      const marker = path.join(data, VENDOR_COPIES_FOLDER, name, VENDOR_COPY_RUN_MARKER);
      const planted = new Date('2025-01-01T00:00:00.000Z');
      utimesSync(marker, planted, planted);
      const modified = (): number => statSync(marker).mtimeMs;
      mock.timers.tick(29_999);
      assert.equal(modified(), planted.getTime(), 'not refreshed before 30 seconds');
      mock.timers.tick(1);
      assert.equal(modified(), start + 30_000, 'refreshed at 30 seconds');
      mock.timers.tick(30_000);
      assert.equal(modified(), start + 60_000, 'refreshed again at 60 seconds');
      await run.release();
      assert.deepEqual(readdirSync(path.join(data, VENDOR_COPIES_FOLDER)), []);
      assert.doesNotThrow(() => mock.timers.tick(90_000), 'no refresh runs after release');
    } finally {
      mock.timers.reset();
    }
  });
});
