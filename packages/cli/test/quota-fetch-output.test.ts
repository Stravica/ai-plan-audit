// Code hygiene of where a failed fetch is told; bound to no criterion. The stand-in is started, never Claude Code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { needsStandIn, withHome } from './claude-stand-in.js';

test('hygiene: a failed fetch with --json prints one document on standard output and the same message on standard error', needsStandIn, async () => {
  await withHome(async (home) => {
    await home.standIn.plan({ stdout: 'no report here\n' });
    const failed = await home.run(['quota', '--fetch', '--no-scan', '--json']);
    assert.equal(failed.status, 7, failed.stderr);
    const document = JSON.parse(failed.stdout) as { code: string; message: string };
    assert.equal(document.code, 'noUsageReport');
    assert.ok(failed.stderr.split('\n').includes(`aiplanaudit: ${document.message}`), failed.stderr);
    const plain = await home.run(['quota', '--fetch', '--no-scan']);
    assert.equal(plain.status, 7);
    assert.equal(plain.stdout, '');
    assert.ok(plain.stderr.includes(document.message));
  });
});
