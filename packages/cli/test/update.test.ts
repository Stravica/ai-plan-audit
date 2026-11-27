import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { formatUpdate, type UpdateDocument } from '../src/verbs/update.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

async function withCliEnvironment(runTest: (input: {
  root: string; store: string; env: NodeJS.ProcessEnv; requests: () => number;
}) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const claude = path.join(root, 'claude');
    const codex = path.join(root, 'codex');
    const store = path.join(root, 'store');
    await Promise.all([mkdir(claude), mkdir(codex)]);
    let count = 0;
    const server = createServer((_request, response) => { count += 1; response.end('{}'); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex,
        AIPLANAUDIT_HOME: store, AIPLANAUDIT_TEST_FEED_BASE_URL: `http://127.0.0.1:${address.port}` };
      await runTest({ root, store, env, requests: () => count });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
}

function run(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env });
}

test('the daily update check names a failure in its final words', async () => {
  const main = await readFile(path.join('packages', 'cli', 'src', 'main.ts'), 'utf8');
  assert.ok(main.includes('warn(`Update check failed: ${error instanceof Error ? error.message : \'local state could not be read\'}`);'));
});

test('update and version check expose structured help and reject unknown flags', async () => {
  await withCliEnvironment(async ({ env }) => {
    for (const args of [['update', '--help'], ['help', 'update'], ['version', '--help'], ['help', 'version']]) {
      const result = run(args, env);
      assert.equal(result.status, 0, result.stderr);
      for (const heading of ['Usage:', 'Flags:', 'Exit codes:', 'Source of truth:']) assert.match(result.stdout, new RegExp(heading));
    }
    const bad = run(['update', '--unknown'], env);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    const badVersion = run(['version', '--check', '--unknown'], env);
    assert.equal(badVersion.status, 1);
    assert.equal(badVersion.stdout, '');
  });
});

test('update, version check and doctor report the inert feed with zero requests', async () => {
  await withCliEnvironment(async ({ env, requests }) => {
    const update = run(['update', '--json'], env);
    assert.equal(update.status, 0, update.stderr);
    const updateDocument = JSON.parse(update.stdout) as { schema: string; feed: { status: string }; reparse: { attempted: number } };
    assert.equal(updateDocument.schema, 'aiplanaudit.update.v1');
    assert.equal(updateDocument.feed.status, 'disabled');
    assert.equal(updateDocument.reparse.attempted, 0);

    const version = run(['version', '--check', '--json'], env);
    assert.equal(version.status, 0, version.stderr);
    const versionDocument = JSON.parse(version.stdout) as { schema: string; check: { status: string } };
    assert.equal(versionDocument.schema, 'aiplanaudit.version.v1');
    assert.equal(versionDocument.check.status, 'disabled');

    const doctor = run(['doctor', '--json'], env);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.equal((JSON.parse(doctor.stdout) as { feed: { status: string } }).feed.status, 'disabled');
    assert.equal(requests(), 0);
  });
});

test('update table and version check newer-version copy stay on stdout only', async () => {
  await withCliEnvironment(async ({ env }) => {
    const update = run(['update'], env);
    assert.equal(update.status, 0);
    assert.match(update.stdout, /Update checks are off in this build/);
    assert.equal(update.stderr, '');
    const version = run(['version', '--check'], env);
    assert.equal(version.status, 0);
    assert.match(version.stdout, /Update checks are off in this build/);
    assert.equal(version.stderr, '');
  });
});

test('bare version and statusline hook never touch feed state or network', async () => {
  await withCliEnvironment(async ({ store, env, requests }) => {
    const bare = run(['--version'], env);
    assert.equal(bare.status, 0);
    assert.match(bare.stdout, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?\s*$/);
    await assert.rejects(access(store));

    const hookStore = path.join(path.dirname(store), 'hook-store');
    const hook = run(['statusline', '--store', hookStore], { ...env, AIPLANAUDIT_HOME: hookStore });
    assert.equal(hook.status, 0);
    assert.equal(hook.stdout, '');
    assert.equal(hook.stderr, '');
    assert.equal(requests(), 0);
    const names = await readdir(hookStore);
    assert.equal(names.includes('update-check.json'), false);
  });
});

test('ordinary verbs do not write daily state while the feed switch is off', async () => {
  await withCliEnvironment(async ({ store, env, requests }) => {
    const sources = run(['sources', '--json'], env);
    assert.equal(sources.status, 0, sources.stderr);
    assert.equal(requests(), 0);
    await assert.rejects(access(path.join(store, 'update-check.json')));
  });
});

test('update re-parse line reads a count of one record in the singular', () => {
  const document = (count: number) => ({ schema: 'aiplanaudit.update.v1', currentVersion: '0.1.0', feed: { detail: 'off' },
    wouldReparse: [], reparse: { attempted: count, eventsConverted: count, recordsAdded: count, recordsUpdated: count, remaining: 0 },
    updatePath: 'npm' }) as unknown as UpdateDocument;
  assert.match(formatUpdate(document(1)),
    /^Re-parsed with built-in readers: 1 attempted, 1 converted, 1 record added, 1 record updated, 0 of those still unparsed$/m);
  assert.match(formatUpdate(document(2)),
    /^Re-parsed with built-in readers: 2 attempted, 2 converted, 2 records added, 2 records updated, 0 of those still unparsed$/m);
  assert.match(formatUpdate(document(0)), /^This build did not check which raw events could be parsed again with newer parsing code\.$/m);
  assert.match(formatUpdate(document(0)), /^To update, run npm install -g aiplanaudit$/m);
});
