import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { appendFile, cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, URL } from 'node:url';

const FIXTURE_GROUPS = [
  { vendor: 'claude', versions: ['2.1.319', '2.1.325', '2.1.325-subagent'] },
  { vendor: 'codex', versions: ['0.152.0', '0.153.4', '0.166.0'] },
  { vendor: 'cursor', versions: ['3.30.14'] },
];

const ISSUE_LABELS = ['maintainer', 'reader-break'];

async function findJsonl(folder) {
  const entries = await readdir(folder, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      const nested = await findJsonl(target);
      if (nested) return nested;
    }
    if (entry.isFile() && entry.name.endsWith('.jsonl')) return target;
  }
  return undefined;
}

async function plantUnknownEvent(vendor, home) {
  if (vendor === 'cursor') {
    const target = await findLog(home);
    // PLACEHOLDER COPY
    if (!target) throw new Error('fixture home has no log file for cursor');
    const event = {
      level: 'debug',
      key: 'synthetic-maintainer-break',
      message: 'synthetic maintainer format break fixture',
      metadata: {
        inputTokens: 'not-a-number',
        outputTokens: '1',
        cacheReadTokens: '0',
        cacheWriteTokens: '0',
        modelName: 'synthetic-model-maintainer',
        client_version: '3.30.14',
      },
    };
    await appendFile(target, `2026-11-16 00:00:00.000 [info] ${JSON.stringify(event)}\n`);
    return;
  }
  const target = await findJsonl(home);
  if (!target) throw new Error(`fixture home has no JSONL file for ${vendor}`);
  const event = vendor === 'claude'
    ? { type: 'maintainer-planted-unknown', timestamp: '2026-11-16T00:00:00.000Z', version: 'synthetic-maintainer' }
    : { type: 'maintainer_planted_unknown', timestamp: '2026-11-16T00:00:00.000Z', payload: {} };
  await appendFile(target, `${JSON.stringify(event)}\n`);
}

async function findLog(folder) {
  const entries = await readdir(folder, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      const nested = await findLog(target);
      if (nested) return nested;
    }
    if (entry.isFile() && entry.name.endsWith('.log')) return target;
  }
  return undefined;
}

async function loadEngine(repositoryRoot) {
  const engineFile = path.join(repositoryRoot, 'packages', 'engine', 'dist', 'index.js');
  return import(pathToFileURL(engineFile).href);
}

async function scanFixture(engine, definition, repositoryRoot, scratch, plantedBreak, env) {
  const fixtureName = `${definition.vendor}-${definition.version}`;
  const fixtureRoot = path.join(repositoryRoot, 'packages', 'engine', 'src', 'readers', definition.vendor,
    'fixtures', definition.version);
  const home = path.join(scratch, 'homes', fixtureName);
  await cp(path.join(fixtureRoot, 'home'), home, { recursive: true });
  if (plantedBreak === fixtureName) await plantUnknownEvent(definition.vendor, home);
  const totals = JSON.parse(await readFile(path.join(fixtureRoot, 'totals.json'), 'utf8'));
  const baseline = Number(totals.unknownEvents ?? 0);
  const store = await engine.openStore({ storeOverride: path.join(scratch, 'stores', fixtureName) });
  let summary;
  try {
    const scanEnvironment = {
      ...env,
      HOME: path.join(scratch, 'home'),
      USERPROFILE: path.join(scratch, 'home'),
      CLAUDE_CONFIG_DIR: definition.vendor === 'claude' ? home : path.join(scratch, 'empty-claude'),
      CODEX_HOME: definition.vendor === 'codex' ? home : path.join(scratch, 'empty-codex'),
      AIPLANAUDIT_HOME: path.join(scratch, 'audit'),
    };
    if (definition.vendor === 'claude') summary = await engine.scanClaude(store, scanEnvironment);
    else if (definition.vendor === 'codex') summary = await engine.scanCodex(store, scanEnvironment);
    else summary = await engine.scanCursor(store, scanEnvironment, undefined, { home });
  } finally {
    await store.close();
  }
  return {
    fixture: fixtureName,
    vendor: definition.vendor,
    fixtureVersion: definition.version,
    readerVersion: definition.vendor === 'claude' ? engine.CLAUDE_READER_VERSION
      : definition.vendor === 'codex' ? engine.CODEX_READER_VERSION : engine.CURSOR_READER_VERSION,
    unknownEvents: summary.unknownEvents,
    baseline,
    passed: summary.unknownEvents <= baseline,
  };
}

function issueBaseUrl(env) {
  if (env.AIPLANAUDIT_TEST_ISSUE_BASE_URL) {
    const url = new URL(env.AIPLANAUDIT_TEST_ISSUE_BASE_URL);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      throw new Error('test issue base URL must use HTTP on 127.0.0.1');
    }
    return url.origin;
  }
  if (env.GITHUB_ACTIONS !== 'true') throw new Error('issue creation is allowed only in GitHub Actions or against loopback');
  const url = new URL(env.GITHUB_API_URL ?? 'https://api.github.com');
  if (url.protocol !== 'https:') throw new Error('GitHub issue base URL must use HTTPS');
  return url.origin;
}

function actionsRunUrl(env) {
  if (!env.GITHUB_SERVER_URL || !env.GITHUB_REPOSITORY || !env.GITHUB_RUN_ID) return 'unavailable';
  return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
}

export function buildMaintainerIssue(failure, vendorCliVersion, env) {
  return {
    title: `maintainer: ${failure.vendor} reader break on ${failure.fixture}`,
    labels: ISSUE_LABELS,
    body: [
      `Vendor: ${failure.vendor}`,
      `Reader version: ${failure.readerVersion}`,
      `Vendor CLI version: ${vendorCliVersion}`,
      `Fixture: ${failure.fixture}`,
      `Unknown events: ${failure.unknownEvents}`,
      `Baseline: ${failure.baseline}`,
      `Run: ${actionsRunUrl(env)}`,
      '',
      'The check used synthetic fixture content. No account, credential or model call was used.',
    ].join('\n'),
  };
}

function issueRequestContext(env) {
  const baseUrl = issueBaseUrl(env);
  const repository = env.GITHUB_REPOSITORY ?? 'stravica/ai-plan-audit';
  const headers = { 'content-type': 'application/json', accept: 'application/vnd.github+json' };
  if (!env.AIPLANAUDIT_TEST_ISSUE_BASE_URL) {
    if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is required in GitHub Actions');
    headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
    headers['x-github-api-version'] = '2022-11-28';
  }
  return { baseUrl, repository, headers };
}

async function listOpenIssueTitles(env) {
  const { baseUrl, repository, headers } = issueRequestContext(env);
  const response = await globalThis.fetch(`${baseUrl}/repos/${repository}/issues?state=open&labels=${ISSUE_LABELS[0]}`, {
    method: 'GET',
    headers,
  });
  if (!response.ok) throw new Error(`issue sink returned HTTP ${response.status}`);
  const issues = await response.json();
  if (!Array.isArray(issues)) throw new Error('issue sink returned an invalid issue list');
  return new Set(issues.flatMap((issue) => typeof issue?.title === 'string' ? [issue.title] : []));
}

async function openIssue(failure, vendorCliVersion, env) {
  const { baseUrl, repository, headers } = issueRequestContext(env);
  const response = await globalThis.fetch(`${baseUrl}/repos/${repository}/issues`, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildMaintainerIssue(failure, vendorCliVersion, env)),
  });
  if (!response.ok) throw new Error(`issue sink returned HTTP ${response.status}`);
}

function captureVersion(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['--version'], { env, shell: process.platform === 'win32' });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`vendor CLI version command exited ${code}: ${Buffer.concat(stderr).toString('utf8').trim()}`));
      else resolve(Buffer.concat(stdout).toString('utf8').trim().split(/\r?\n/, 1)[0] || 'unknown');
    });
  });
}

export async function captureVendorCliVersions(commands, env, capture = captureVersion) {
  const vendorCliEnvironment = Object.fromEntries(Object.entries(env).filter(([key]) => (
    !key.startsWith('GITHUB_') && !key.startsWith('ACTIONS_')
  )));
  return {
    claude: commands.claude ? await capture(commands.claude, vendorCliEnvironment) : 'not-captured',
    codex: commands.codex ? await capture(commands.codex, vendorCliEnvironment) : 'not-captured',
    cursor: 'not-captured',
  };
}

export async function runMaintainerCheck(options = {}) {
  const repositoryRoot = path.resolve(options.repositoryRoot ?? '.');
  const env = options.env ?? process.env;
  const definitions = FIXTURE_GROUPS.flatMap((group) => group.versions.map((version) => ({ vendor: group.vendor, version })));
  const knownFixtures = new Set(definitions.map((definition) => `${definition.vendor}-${definition.version}`));
  const plantedBreak = options.plantedBreak ?? '';
  if (plantedBreak && !knownFixtures.has(plantedBreak)) throw new Error(`unknown planted-break fixture: ${plantedBreak}`);
  const scratch = await mkdtemp(path.join(env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-maintainer-'));
  try {
    const engine = await loadEngine(repositoryRoot);
    const vendorCliVersions = options.vendorCliVersions ?? await captureVendorCliVersions(options.vendorCliCommands ?? {}, {
      ...env,
      HOME: path.join(scratch, 'home'),
      USERPROFILE: path.join(scratch, 'home'),
      CLAUDE_CONFIG_DIR: path.join(scratch, 'claude'),
      CODEX_HOME: path.join(scratch, 'codex'),
      AIPLANAUDIT_HOME: path.join(scratch, 'audit'),
    });
    const fixtures = [];
    for (const definition of definitions) {
      fixtures.push(await scanFixture(engine, definition, repositoryRoot, scratch, plantedBreak, env));
    }
    const failures = fixtures.filter((fixture) => !fixture.passed);
    const openIssueTitles = failures.length > 0 ? await listOpenIssueTitles(env) : new Set();
    let issuesOpened = 0;
    for (const failure of failures) {
      const title = buildMaintainerIssue(failure, vendorCliVersions[failure.vendor], env).title;
      if (openIssueTitles.has(title)) continue;
      await openIssue(failure, vendorCliVersions[failure.vendor], env);
      openIssueTitles.add(title);
      issuesOpened += 1;
    }
    return {
      schema: 'aiplanaudit.maintainer.v1',
      plantedBreak: plantedBreak || null,
      vendorCliVersions,
      fixtures,
      issuesOpened,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function parseArguments(arguments_) {
  const options = { plantedBreak: '', vendorCliCommands: {} };
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    const value = arguments_[index + 1];
    if (argument === '--plant-break' && value !== undefined) { options.plantedBreak = value; index += 1; continue; }
    if (argument === '--claude-cli' && value !== undefined) { options.vendorCliCommands.claude = value; index += 1; continue; }
    if (argument === '--codex-cli' && value !== undefined) { options.vendorCliCommands.codex = value; index += 1; continue; }
    throw new Error(`unknown or incomplete argument: ${argument}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runMaintainerCheck(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
