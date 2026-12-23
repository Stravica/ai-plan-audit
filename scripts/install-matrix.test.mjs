import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workflowPath = path.resolve('.github', 'workflows', 'install-matrix.yml');
const ciWorkflowPath = path.resolve('.github', 'workflows', 'ci.yml');
const helperPath = path.resolve('scripts', 'install-matrix.mjs');

function workflowJobs(workflow) {
  const jobsHeading = /^jobs:\n/m.exec(workflow);
  const jobsBlock = jobsHeading ? workflow.slice((jobsHeading.index ?? 0) + jobsHeading[0].length) : '';
  const jobs = new Map();
  const jobMatches = [...jobsBlock.matchAll(/^ {2}([a-z0-9-]+):\n/gm)];
  for (const [index, match] of jobMatches.entries()) {
    const start = match.index ?? 0;
    const end = jobMatches[index + 1]?.index ?? jobsBlock.length;
    jobs.set(match[1], jobsBlock.slice(start, end));
  }
  return jobs;
}

test('CI runs the memory test on both Ubuntu jobs and on macOS, never on Windows', async () => {
  const workflow = await readFile(ciWorkflowPath, 'utf8');
  const jobs = workflowJobs(workflow);
  assert.deepEqual([...jobs.keys()], ['ubuntu-npm-10', 'ubuntu-npm-11', 'windows', 'macos']);

  const expectedNames = new Map([
    ['ubuntu-npm-10', 'ubuntu npm 10'],
    ['ubuntu-npm-11', 'ubuntu npm 11'],
    ['windows', 'windows shipped npm'],
    ['macos', 'macos shipped npm'],
  ]);
  for (const [jobId, name] of expectedNames) {
    assert.match(jobs.get(jobId) ?? '', new RegExp(`^  ${jobId}:\\n    name: ${name}$`, 'm'));
  }

  for (const jobId of ['ubuntu-npm-10', 'ubuntu-npm-11', 'macos']) {
    const job = jobs.get(jobId) ?? '';
    assert.equal((job.match(/- run: pnpm test:memory/g) ?? []).length, 1,
      `${jobId} must run pnpm test:memory exactly once`);
    assert.match(job, /- run: pnpm test\n {6}- run: pnpm test:memory\n {6}- run: pnpm pack:smoke/,
      `${jobId} must run pnpm test:memory directly after pnpm test`);
  }

  for (const jobId of ['windows']) {
    assert.doesNotMatch(jobs.get(jobId) ?? '', /- run: pnpm test:memory/,
      `${jobId} must not run pnpm test:memory`);
  }
});

test('install matrix covers every ruled platform and Node version', async () => {
  const workflow = await readFile(workflowPath, 'utf8').catch(() => '');
  assert.ok(workflow, 'install matrix workflow must exist');
  assert.match(workflow, /pull_request:\s*\n\s*paths:/);
  for (const requiredPath of ['package.json', 'packages/*/package.json', 'pnpm-lock.yaml',
    '.github/workflows/install-matrix.yml']) {
    assert.ok(workflow.includes(`- '${requiredPath}'`), `pull request paths must include ${requiredPath}`);
  }
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /permissions:\s*\n\s*contents: read/);
  assert.match(workflow, /fail-fast: false/);
  assert.match(workflow, /timeout-minutes: \d+/);

  const platforms = [...workflow.matchAll(/^\s+runner: (\S+)$/gm)].map((match) => match[1]);
  const nodeBlock = /\n\s+node:\n((?:\s+- '[^']+'\n)+)/.exec(workflow)?.[1] ?? '';
  const nodeVersions = [...nodeBlock.matchAll(/- '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(platforms, ['ubuntu-latest', 'ubuntu-24.04-arm', 'macos-latest', 'macos-15-intel', 'windows-latest']);
  assert.deepEqual(nodeVersions, ['22.15.0', '24', '26']);
  assert.equal(platforms.length * nodeVersions.length, 15);
  assert.doesNotMatch(workflow, /^\s+(?:include|exclude):/m);

  for (const action of ['actions/checkout@v4.2.2', 'actions/setup-node@v4.4.0', 'pnpm/action-setup@v4.2.0']) {
    assert.ok(workflow.includes(`uses: ${action}`), `workflow must pin ${action}`);
  }
  assert.match(workflow, /version: 10\.32\.1/);
  assert.match(workflow, /run: pnpm install --frozen-lockfile/);
  assert.match(workflow, /run: node scripts\/install-matrix\.mjs/);
  assert.doesNotMatch(workflow, /^\s+secrets:/m);
  for (const line of workflow.split('\n').filter((item) => /^\s*-?\s*run:/.test(item))) {
    assert.doesNotMatch(line, /\$\{\{/);
  }
});

test('install matrix helper reports the driver loaded by doctor', async () => {
  const helper = await import(pathToFileURL(helperPath).href);
  assert.equal(typeof helper.inspectInstalledDriver, 'function');
  const line = await helper.inspectInstalledDriver({
    command: process.execPath,
    commandArgs: [path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js')],
    platform: `${os.platform()}-${os.arch()}`,
  });
  assert.match(line, new RegExp(`^install-matrix platform=${os.platform()}-${os.arch()} node=${process.version.replaceAll('.', '\\.')} driver=(better-sqlite3|sql\\.js)$`));
});
