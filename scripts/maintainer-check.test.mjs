import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureVendorCliVersions, runMaintainerCheck } from './maintainer-check.mjs';

const repositoryRoot = path.resolve('.');

async function withScratch(run) {
  const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-maintainer-test-'));
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    AIPLANAUDIT_HOME: path.join(root, 'audit'),
  };
  try {
    await run({ root, env });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withIssueSink(run) {
  const requests = [];
  const issues = [];
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      requests.push({ method: request.method, url: request.url, body: null });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(issues));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ method: request.method, url: request.url, body });
    issues.push({ title: body.title });
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end('{"number":1}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('issue sink did not bind');
  try {
    await run({ requests, baseUrl: `http://127.0.0.1:${address.port}` });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('maintainer clean corpus scans every fixture and opens no issue', async () => {
  await withScratch(async ({ env }) => {
    await withIssueSink(async ({ requests, baseUrl }) => {
      const result = await runMaintainerCheck({
        repositoryRoot,
        env: { ...env, AIPLANAUDIT_TEST_ISSUE_BASE_URL: baseUrl },
        vendorCliVersions: { claude: '2.1.999-synthetic', codex: '0.999.0-synthetic', cursor: 'not-captured' },
      });
      assert.equal(result.fixtures.length, 7);
      assert.deepEqual(result.fixtures.find((fixture) => fixture.fixture === 'cursor-3.30.14'), {
        fixture: 'cursor-3.30.14',
        vendor: 'cursor',
        fixtureVersion: '3.30.14',
        readerVersion: 'cursor-1',
        unknownEvents: 0,
        baseline: 0,
        passed: true,
      });
      assert.ok(result.fixtures.every((fixture) => fixture.unknownEvents === fixture.baseline));
      assert.equal(result.issuesOpened, 0);
      assert.equal(requests.length, 0);
    });
  });
});

test('maintainer Cursor planted break opens one issue with its uncaptured vendor version', async () => {
  await withScratch(async ({ env }) => {
    await withIssueSink(async ({ requests, baseUrl }) => {
      const repository = 'fixture-owner/fixture-repository';
      const result = await runMaintainerCheck({
        repositoryRoot,
        env: { ...env, AIPLANAUDIT_TEST_ISSUE_BASE_URL: baseUrl, GITHUB_REPOSITORY: repository },
        plantedBreak: 'cursor-3.30.14',
        vendorCliVersions: { claude: '2.1.999-synthetic', codex: '0.999.0-synthetic', cursor: 'not-captured' },
      });
      assert.equal(result.issuesOpened, 1);
      assert.equal(requests.length, 2);
      assert.match(requests[1]?.body.title, /^maintainer: cursor reader break on cursor-3\.30\.14$/);
      assert.match(requests[1]?.body.body, /Vendor CLI version: not-captured/);
      assert.match(requests[1]?.body.body, /Unknown events: 1/);
      assert.match(requests[1]?.body.body, /Baseline: 0/);
    });
  });
});

test('maintainer planted break opens exactly one issue naming only the failing fixture', async () => {
  await withScratch(async ({ env }) => {
    await withIssueSink(async ({ requests, baseUrl }) => {
      const repository = 'fixture-owner/fixture-repository';
      const result = await runMaintainerCheck({
        repositoryRoot,
        env: { ...env, AIPLANAUDIT_TEST_ISSUE_BASE_URL: baseUrl, GITHUB_REPOSITORY: repository },
        plantedBreak: 'claude-2.1.325',
        vendorCliVersions: { claude: '2.1.999-synthetic', codex: '0.999.0-synthetic' },
      });
      assert.equal(result.issuesOpened, 1);
      assert.equal(requests.length, 2);
      assert.equal(requests[0]?.method, 'GET');
      assert.equal(requests[0]?.url, `/repos/${repository}/issues?state=open&labels=maintainer`);
      assert.equal(requests[1]?.method, 'POST');
      assert.equal(requests[1]?.url, `/repos/${repository}/issues`);
      assert.match(requests[1]?.body.title, /^maintainer: claude reader break on claude-2\.1\.325$/);
      assert.match(requests[1]?.body.body, /Fixture: claude-2\.1\.325/);
      assert.match(requests[1]?.body.body, /Unknown events: 1/);
      assert.match(requests[1]?.body.body, /Baseline: 0/);
      assert.deepEqual(requests[1]?.body.labels, ['maintainer', 'reader-break']);
    });
  });
});

test('maintainer repeated break does not open a duplicate issue', async () => {
  await withScratch(async ({ env }) => {
    await withIssueSink(async ({ requests, baseUrl }) => {
      const options = {
        repositoryRoot,
        env: { ...env, AIPLANAUDIT_TEST_ISSUE_BASE_URL: baseUrl },
        plantedBreak: 'claude-2.1.325',
        vendorCliVersions: { claude: '2.1.999-synthetic', codex: '0.999.0-synthetic' },
      };
      const first = await runMaintainerCheck(options);
      const second = await runMaintainerCheck(options);
      assert.equal(first.issuesOpened, 1);
      assert.equal(second.issuesOpened, 0);
      assert.equal(requests.filter((request) => request.method === 'POST').length, 1);
    });
  });
});

test('maintainer test issue override accepts loopback only', async () => {
  await withScratch(async ({ env }) => {
    await assert.rejects(runMaintainerCheck({
      repositoryRoot,
      env: { ...env, AIPLANAUDIT_TEST_ISSUE_BASE_URL: 'http://example.invalid' },
      plantedBreak: 'codex-0.153.4',
      vendorCliVersions: { claude: 'synthetic', codex: 'synthetic' },
    }), /test issue base URL must use HTTP on 127\.0\.0\.1/);
  });
});

test('maintainer workflow is dispatch-only with least privilege and pinned tools', async () => {
  const workflow = await readFile(path.join(repositoryRoot, '.github', 'workflows', 'maintainer.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+plantedBreak:/);
  assert.match(workflow, /default: ''/);
  assert.match(workflow, /# schedule disabled; this workflow runs only when started by hand\./);
  assert.match(workflow, /# schedule:\s*\n\s+#\s+- cron: '17 5 \* \* \*'/);
  assert.doesNotMatch(workflow, /^\s+schedule:/m);
  assert.match(workflow, /permissions:\s*\n\s+contents: read\s*\n\s+issues: write/);
  assert.match(workflow, /actions\/checkout@v4\.2\.2\s*\n\s+with:\s*\n\s+persist-credentials: false/);
  assert.match(workflow, /actions\/setup-node@v4\.4\.0/);
  assert.match(workflow, /pnpm\/action-setup@v4\.2\.0/);
  assert.match(workflow, /node-version: '22'/);
  assert.match(workflow, /version: 10\.32\.1/);
  // H1: each vendor CLI is pinned at an exact <major>.<minor>.<patch> version, and nothing installs @latest.
  assert.match(workflow, /npm install --ignore-scripts --prefix "\$RUNNER_TEMP\/vendor-clis" @anthropic-ai\/claude-code@\d+\.\d+\.\d+ @openai\/codex@\d+\.\d+\.\d+[ \t]*$/m);
  assert.doesNotMatch(workflow, /@latest\b/);
  assert.match(workflow, /node scripts\/maintainer-check\.mjs/);
  assert.doesNotMatch(workflow, /^\s*run:[^\n]*\$\{\{/m);
  assert.match(workflow, /PLANTED_BREAK: \$\{\{ inputs\.plantedBreak \}\}/);
  assert.match(workflow, /--plant-break "\$PLANTED_BREAK"/);
  assert.doesNotMatch(workflow, /secrets\./);
  assert.doesNotMatch(workflow.replace('persist-credentials: false', ''), /model|credential|sign-in/i);
});

// UC11-refuse: steps that mean to reach a release feed, each as `<file>: <job>: <step line>`. None
// of the workflows has one in this round.
const updateCheckFeedSteps = new Set([]);

test('UC11-refuse: every workflow switches the update check off at workflow level, and no job or step sets it unless named', async () => {
  const folder = path.join(repositoryRoot, '.github', 'workflows');
  const names = (await readdir(folder)).filter((name) => /\.ya?ml$/.test(name)).sort();
  assert.ok(names.length > 0, 'UC11-refuse: no workflow file found');
  const failures = [];
  for (const name of names) {
    const lines = (await readFile(path.join(folder, name), 'utf8')).split(/\r?\n/);
    const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
    const envAt = lines.findIndex((line) => /^env:\s*$/.test(line));
    let off = false;
    if (envAt >= 0 && (jobsAt < 0 || envAt < jobsAt)) {
      for (const line of lines.slice(envAt + 1)) {
        if (/^\S/.test(line)) break;
        if (/^\s+AIPLANAUDIT_UPDATE_CHECK:\s*(?:off|'off'|"off")\s*(?:#.*)?$/.test(line)) off = true;
      }
    }
    if (!off) failures.push(`${name}: no column-0 env: block before jobs: sets AIPLANAUDIT_UPDATE_CHECK to off`);
    let job = '';
    let step = '';
    for (const line of jobsAt >= 0 ? lines.slice(jobsAt + 1) : []) {
      const jobHeading = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (jobHeading) { job = jobHeading[1]; step = ''; continue; }
      if (/^\s+- /.test(line)) step = line.trim();
      if (!/AIPLANAUDIT_UPDATE_CHECK\s*[:=]/.test(line)) continue;
      const place = `${name}: ${job}${step ? `: ${step}` : ''}`;
      if (!updateCheckFeedSteps.has(place)) failures.push(`${place} sets AIPLANAUDIT_UPDATE_CHECK and is not on the named list`);
    }
  }
  assert.deepEqual(failures, []);
});

test('maintainer vendor CLI environment excludes GitHub Actions variables', async () => {
  await withScratch(async ({ env }) => {
    let capturedEnvironment;
    const capturedCommands = [];
    const result = await captureVendorCliVersions({ claude: 'synthetic-claude', cursor: 'synthetic-cursor' }, {
      ...env,
      GITHUB_TOKEN: 'synthetic-token',
      GITHUB_REPOSITORY: 'fixture-owner/fixture-repository',
      ACTIONS_RUNTIME_TOKEN: 'synthetic-actions-token',
    }, async (command, childEnvironment) => {
      capturedCommands.push(command);
      capturedEnvironment = childEnvironment;
      return '1.2.3-synthetic';
    });
    assert.equal(result.claude, '1.2.3-synthetic');
    assert.equal(result.cursor, 'not-captured');
    assert.deepEqual(capturedCommands, ['synthetic-claude']);
    assert.ok(capturedEnvironment);
    assert.deepEqual(
      Object.keys(capturedEnvironment).filter((key) => key.startsWith('GITHUB_') || key.startsWith('ACTIONS_')),
      [],
    );
  });
});

test('maintainer issue document defines the morning task contract and run estimate', async () => {
  const document = await readFile(path.join(repositoryRoot, 'docs', 'maintainer-issues.md'), 'utf8');
  assert.match(document, /`maintainer: <vendor> reader break on <fixture>`/);
  assert.match(document, /`maintainer` and `reader-break`/);
  for (const field of ['Vendor', 'Reader version', 'Vendor CLI version', 'Fixture', 'Unknown events', 'Baseline', 'Run']) {
    assert.match(document, new RegExp(`- ${field}:`));
  }
  assert.match(document, /estimated at 3 minutes on an Ubuntu runner/i);
  assert.match(document, /version commands only/i);
  assert.match(document, /does not sign in or make a model call/i);
  assert.match(document, /Issues list the vendor, reader version, vendor CLI version, fixture, unknown-event count, baseline and run link\./);
});

test('maintainer data-source and privacy disclosures exclude installed CLI user data', async () => {
  const dataSources = await readFile(path.join(repositoryRoot, 'docs', 'reference.md'), 'utf8');
  const privacy = await readFile(path.join(repositoryRoot, 'docs', 'privacy.md'), 'utf8');
  assert.ok(dataSources.includes("The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. Telemetry sending is on by default. The configured release feed is `https://aiplanaudit.app/releases.json`. By default, AI Plan Audit checks for updates at most once every 24 hours, after an ordinary command's output. You can stop telemetry with `aiplanaudit telemetry off`. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`. Test overrides for both endpoints must use loopback addresses.\n\nThe reader maintainer is separate from the installed CLI, which does not run it. Its workflow has no enabled schedule. The maintainer opens an issue only when a synthetic fixture exceeds its committed unknown-event baseline. It avoids duplicate issues by title. Outside the workflow, its issue endpoint must use HTTP with `127.0.0.1`."));
  assert.ok(dataSources.includes("The reader maintainer does not capture Cursor's vendor version and reports it as `not-captured`. It checks Cursor's committed synthetic fixture only.\n"));
  assert.match(privacy, /records only their version output, and scans temporary copies of committed synthetic fixtures/);
  assert.match(privacy, /This automation is not part of the installed CLI and reads no user data/);
});

test('privacy network paragraph says Cursor is read with no network call', async () => {
  const privacy = await readFile(path.join(repositoryRoot, 'docs', 'privacy.md'), 'utf8');
  assert.ok(privacy.includes("The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. With telemetry on, an ordinary command can send an aggregate snapshot after printing its output. When you run `prices --check`, it makes network requests to check prices. It reads the public LiteLLM model price JSON and models.dev API JSON to check prices. Neither response is stored. Each response is limited to 16 MiB and 25 seconds. `quota --fetch` starts Claude Code, which makes its own request to Anthropic. Cursor is read from local files only, with no network call.\n"));
});

test('maintainer check is wired into root scripts and the full test run', async () => {
  const manifest = JSON.parse(await readFile(path.join(repositoryRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts['maintainer:check'], 'node scripts/build.mjs && node scripts/maintainer-check.mjs');
  assert.equal(manifest.scripts['test:maintainer'], 'node scripts/build.mjs && node --test scripts/maintainer-check.test.mjs');
  const runner = await readFile(path.join(repositoryRoot, 'scripts', 'test.mjs'), 'utf8');
  assert.match(runner, /runNode\(\['--test', '--test-concurrency=1', 'scripts\/maintainer-check\.test\.mjs'\]\);/);
});
