import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../../../engine/src/test-helpers.js';
import { telemetryCommand } from './telemetry.js';

test('telemetry show keeps both environment opt-outs as the stored off choice', async () => {
  await withTempFolder(async (root) => {
    for (const [name, optOut] of [
      ['do-not-track', { DO_NOT_TRACK: '1' }],
      ['telemetry-environment', { AIPLANAUDIT_TELEMETRY: 'off' }],
    ] as const) {
      const storeOverride = path.join(root, name);
      const environment = {
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        CODEX_HOME: path.join(root, 'codex'),
        AIPLANAUDIT_HOME: path.join(root, 'audit'),
        XDG_CONFIG_HOME: path.join(root, 'xdg'),
      };
      const shown = await telemetryCommand('show', storeOverride, '0.1.0', { ...environment, ...optOut });
      assert.equal(shown.document.schema, 'aiplanaudit.telemetry.v1');

      const status = await telemetryCommand('status', storeOverride, '0.1.0', environment);
      assert.deepEqual(status.document, {
        schema: 'aiplanaudit.telemetry-status.v1',
        choice: 'off',
        effective: 'off',
        reason: 'choice',
        queueCount: 0,
      });
    }
  });
});
