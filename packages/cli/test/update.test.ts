import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { formatUpdate, type UpdateDocument } from '../src/verbs/update.js';
import { spawnEnv } from './spawn-env.js';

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

// Spawned without blocking, so the feed server this file starts answers while the child waits.
function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [bin, ...args], { env: spawnEnv(env) });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.stdin.end();
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('update and version check expose structured help and reject unknown flags', async () => {
  await withCliEnvironment(async ({ env }) => {
    for (const args of [['update', '--help'], ['help', 'update'], ['version', '--help'], ['help', 'version']]) {
      const result = await run(args, env);
      assert.equal(result.status, 0, result.stderr);
      for (const heading of ['Usage:', 'Flags:', 'Exit codes:', 'Source of truth:']) assert.match(result.stdout, new RegExp(heading));
    }
    const bad = await run(['update', '--unknown'], env);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    const badVersion = await run(['version', '--check', '--unknown'], env);
    assert.equal(badVersion.status, 1);
    assert.equal(badVersion.stdout, '');
  });
});

test('UC3/UC10: update, version check and doctor each make their own feed request and report its result', async () => {
  await withCliEnvironment(async ({ env, requests }) => {
    // The feed answers an empty object, which the feed reader refuses: each command reports refused and exits 2.
    const update = await run(['update', '--json'], env);
    const updateDocument = JSON.parse(update.stdout) as { schema: string; feed: { status: string }; reparse: { attempted: number } };
    assert.equal(updateDocument.schema, 'aiplanaudit.update.v1');
    assert.equal(updateDocument.feed.status, 'refused');
    assert.equal(update.status, 2, update.stderr);
    assert.equal(updateDocument.reparse.attempted, 0);

    const version = await run(['version', '--check', '--json'], env);
    const versionDocument = JSON.parse(version.stdout) as { schema: string; check: { status: string } };
    assert.equal(versionDocument.schema, 'aiplanaudit.version.v1');
    assert.equal(versionDocument.check.status, 'refused');
    assert.equal(version.status, 2, version.stderr);

    const doctor = await run(['doctor', '--json'], env);
    assert.equal((JSON.parse(doctor.stdout) as { feed: { status: string } }).feed.status, 'refused');
    assert.equal(doctor.status, 2, doctor.stderr);
    assert.equal(requests(), 3);
  });
});

test('UC5: with the opt-out set, update and version check print the off line on stdout only', async () => {
  await withCliEnvironment(async ({ env, requests }) => {
    const off = { ...env, AIPLANAUDIT_UPDATE_CHECK: 'off' };
    const update = await run(['update'], off);
    assert.equal(update.status, 0);
    assert.ok(update.stdout.split('\n').includes('Feed: AIPLANAUDIT_UPDATE_CHECK has turned update checks off.'), update.stdout);
    assert.equal(update.stderr, '');
    const version = await run(['version', '--check'], off);
    assert.equal(version.status, 0);
    assert.ok(version.stdout.split('\n').includes('Update: AIPLANAUDIT_UPDATE_CHECK has turned update checks off.'), version.stdout);
    assert.equal(version.stderr, '');
    assert.equal(requests(), 0);
  });
});

test('bare version and statusline hook never touch feed state or network', async () => {
  await withCliEnvironment(async ({ store, env, requests }) => {
    const bare = await run(['--version'], env);
    assert.equal(bare.status, 0);
    assert.match(bare.stdout, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?\s*$/);
    await assert.rejects(access(store));

    const hookStore = path.join(path.dirname(store), 'hook-store');
    const hook = await run(['statusline', '--store', hookStore], { ...env, AIPLANAUDIT_HOME: hookStore });
    assert.equal(hook.status, 0);
    assert.equal(hook.stdout, '');
    assert.equal(hook.stderr, '');
    assert.equal(requests(), 0);
    const names = await readdir(hookStore);
    assert.equal(names.includes('update-check.json'), false);
  });
});

test('UC12: an ordinary verb writes no daily state before the first-run notice, and runs the daily check after it', async () => {
  await withCliEnvironment(async ({ store, env, requests }) => {
    const sources = await run(['sources', '--json'], env);
    assert.equal(sources.status, 0, sources.stderr);
    assert.equal(requests(), 0);
    await assert.rejects(access(path.join(store, 'update-check.json')));
    const first = await run(['report', '--json'], env);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(requests(), 0, 'the run that showed the first-run notice made a feed request');
    const next = await run(['sources', '--json'], env);
    assert.equal(next.status, 0, next.stderr);
    assert.equal(requests(), 1, 'UC12: an ordinary verb after the first-run notice made no feed request');
    await access(path.join(store, 'update-check.json'));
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
  // U-16: the feed was not read. U-15: the feed was read and no raw events need newer readers.
  assert.ok(formatUpdate(document(0)).split('\n').includes('The release file was not read, so this command could not check which of your raw events newer readers could parse again.'));
  const read = { ...document(0), feed: { status: 'current', detail: 'AI Plan Audit is current.', exitCode: 0,
    feed: { schema: 'aiplanaudit.release-feed.v1', version: '0.1.0', date: '2026-12-01', minNode: '22.15.0', notesUrl: 'https://aiplanaudit.app/',
      adapters: { claude: 'claude-2', codex: 'codex-2' } } } } as unknown as UpdateDocument;
  assert.ok(formatUpdate(read).split('\n').includes('None of your raw events need newer readers to be parsed again.'));
  assert.match(formatUpdate(document(0)), /^To update, run npm install -g aiplanaudit$/m);
});
