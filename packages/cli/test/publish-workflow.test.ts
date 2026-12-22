// Hygiene for .github/workflows/publish.yml (H1): only one job can mint the npm publish token, and that job runs no
// third-party or repository code. The workflow is read as text, with no YAML dependency.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

const workflowPath = path.resolve('.github', 'workflows', 'publish.yml');

interface Job {
  name: string;
  lines: string[];
}

// The lines of the workflow before `jobs:`, and each job's own lines, comments left out.
function workflowParts(text: string): { top: string[]; jobs: Job[] } {
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  const top = jobsAt < 0 ? lines : lines.slice(0, jobsAt);
  const jobs: Job[] = [];
  for (const line of jobsAt < 0 ? [] : lines.slice(jobsAt + 1)) {
    if (/^\S/.test(line)) break;
    const heading = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (heading?.[1]) { jobs.push({ name: heading[1], lines: [] }); continue; }
    jobs.at(-1)?.lines.push(line);
  }
  return { top, jobs };
}

const grantsIdToken = (lines: string[]): boolean =>
  lines.some((line) => /^\s*id-token:\s*write\b/.test(line) || /^\s*permissions:\s*write-all\b/.test(line));

// What the job holding id-token may not run: a dependency install, any pnpm command, a repository script, a checkout.
const forbidden: Array<[string, RegExp]> = [
  ['pnpm install', /\bpnpm\s+(?:install|i)\b/],
  ['npm ci', /\bnpm\s+ci\b/],
  ['npm install other than the global npm 11.6.2 upgrade', /\bnpm\s+(?:install|i|add)\b(?!\s+--global\s+npm@11\.6\.2\s*$)/],
  ['a pnpm script', /\bpnpm\s+(?!install\b|i\b)[a-z]/],
  ['a repository script', /\bnode\s+(?:\.\/)?scripts\//],
  ['a checkout', /uses:\s*actions\/checkout@/],
];

function publishWorkflowProblems(text: string): string[] {
  const { top, jobs } = workflowParts(text);
  const problems: string[] = [];
  if (grantsIdToken(top)) problems.push('id-token is granted at workflow level');
  const holders = jobs.filter((job) => grantsIdToken(job.lines));
  if (holders.length > 1) problems.push(`id-token is granted to ${holders.length} jobs: ${holders.map((job) => job.name).join(', ')}`);
  for (const job of holders) {
    for (const line of job.lines) {
      for (const [name, pattern] of forbidden) {
        if (pattern.test(line)) problems.push(`${job.name} holds id-token and runs ${name}: ${line.trim()}`);
      }
    }
  }
  return problems;
}

test('publish.yml grants id-token to one job only, and that job installs nothing and runs no repository script', async () => {
  const text = await readFile(workflowPath, 'utf8');
  assert.deepEqual(publishWorkflowProblems(text), []);
  const { jobs } = workflowParts(text);
  const holders = jobs.filter((job) => grantsIdToken(job.lines)).map((job) => job.name);
  assert.deepEqual(holders, ['publish'], 'the publish job is the one holder of id-token');
  const publish = jobs.find((job) => job.name === 'publish');
  assert.ok(publish?.lines.some((line) => /^\s*needs:\s*build\s*$/.test(line)), 'the publish job needs the build job');
  assert.ok(publish?.lines.some((line) => /npm publish "\$TARBALL" --access public/.test(line)), 'the publish job publishes the tarball');
});

test('the publish workflow check refuses each shape it guards against', () => {
  const workflow = (topPermissions: string, buildPermissions: string, publishPermissions: string, publishRun: string): string => [
    'name: publish', 'permissions:', topPermissions, 'jobs:',
    '  build:', '    runs-on: ubuntu-latest', '    permissions:', buildPermissions, '    steps:', '      - run: pnpm install --frozen-lockfile',
    '  publish:', '    needs: build', '    permissions:', publishPermissions, '    steps:', `      - run: ${publishRun}`, '',
  ].join('\n');
  const good = workflow('  contents: read', '      contents: read', '      id-token: write', 'npm publish "$TARBALL" --access public');
  assert.deepEqual(publishWorkflowProblems(good), []);
  assert.deepEqual(publishWorkflowProblems(good.replace('npm publish', 'npm install --global npm@11.6.2\n      - run: npm publish')), []);
  const cases: Array<[string, string]> = [
    ['workflow level', workflow('  contents: read\n  id-token: write', '      contents: read', '      id-token: write', 'npm publish x.tgz')],
    ['two jobs', workflow('  contents: read', '      id-token: write', '      id-token: write', 'npm publish x.tgz')],
    ['write-all on a second job', workflow('  contents: read', '    permissions: write-all', '      id-token: write', 'npm publish x.tgz')],
    ['pnpm install', workflow('  contents: read', '      contents: read', '      id-token: write', 'pnpm install --frozen-lockfile')],
    ['npm ci', workflow('  contents: read', '      contents: read', '      id-token: write', 'npm ci')],
    ['npm install', workflow('  contents: read', '      contents: read', '      id-token: write', 'npm install left-pad')],
    ['pnpm script', workflow('  contents: read', '      contents: read', '      id-token: write', 'pnpm build')],
    ['pnpm publish', workflow('  contents: read', '      contents: read', '      id-token: write', 'pnpm publish --access public')],
    ['node scripts', workflow('  contents: read', '      contents: read', '      id-token: write', 'node scripts/pack-smoke.mjs')],
    ['checkout', workflow('  contents: read', '      contents: read', '      id-token: write', 'npm publish x.tgz\n      - uses: actions/checkout@v4.2.2')],
  ];
  for (const [name, text] of cases) assert.notDeepEqual(publishWorkflowProblems(text), [], `the check let through: ${name}`);
});
