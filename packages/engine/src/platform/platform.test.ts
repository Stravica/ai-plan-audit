import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import envPaths from 'env-paths';
import { resolveOwnFolders } from './index.js';

test('env-paths resolves the documented data folder on the running CI OS', () => {
  const override = process.env.AIPLANAUDIT_HOME;
  delete process.env.AIPLANAUDIT_HOME;
  try {
    const expected = envPaths('aiplanaudit', { suffix: '' }).data;
    assert.equal(resolveOwnFolders().data, expected);
    if (process.platform === 'darwin') {
      assert.equal(expected, path.join(os.homedir(), 'Library', 'Application Support', 'aiplanaudit'));
    } else if (process.platform === 'win32') {
      assert.equal(expected, path.join(process.env.LOCALAPPDATA ?? '', 'aiplanaudit', 'Data'));
    } else {
      assert.equal(expected, path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'aiplanaudit'));
    }
  } finally {
    if (override === undefined) delete process.env.AIPLANAUDIT_HOME;
    else process.env.AIPLANAUDIT_HOME = override;
  }
});

test('AIPLANAUDIT_HOME and store override collapse every own folder', () => {
  const previous = process.env.AIPLANAUDIT_HOME;
  process.env.AIPLANAUDIT_HOME = path.resolve('forced-audit-home');
  try {
    assert.deepEqual(new Set(Object.values(resolveOwnFolders())), new Set([path.resolve('forced-audit-home')]));
    assert.deepEqual(new Set(Object.values(resolveOwnFolders('other-home'))), new Set([path.resolve('other-home')]));
  } finally {
    if (previous === undefined) delete process.env.AIPLANAUDIT_HOME;
    else process.env.AIPLANAUDIT_HOME = previous;
  }
});
