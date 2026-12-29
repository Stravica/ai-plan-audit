// The program that reads the output has gone (C6): every command that prints ends quietly, whether the write fails with
// EPIPE, as a closed pipe does, or with ENOTCONN. Any other write error is still reported. Through the built command line,
// each run in a scratch home of its own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { atMinute, usageRow } from '../../engine/src/issue-fixtures.js';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import type { Store } from '../../engine/src/store/index.js';
import { bin, environmentOf, MACHINE, withHome, type Home, type Ran } from './issues-home.js';
import { spawnEnv } from './spawn-env.js';

// Two weeks of one Codex limit, so quota, rate and drift have something to print.
function plantUsage(store: Store): void {
  for (const [day, inputTokens] of [['2026-10-12', 1000], ['2026-10-19', 2000]] as const) {
    const reading = (minute: number, usedPercent: number): void => {
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: MACHINE, accountId: 'account-one', windowLabel: '5h', windowMinutes: 300,
        usedPercent, resetsAt: `${day}T20:00:00.000Z`, observedAt: atMinute(day, minute), scope: 'all-models', source: 'rollout' }));
    };
    reading(0, 10);
    store.upsertRecord(usageRow({ id: `codex:response:${day}`, vendor: 'codex', at: atMinute(day, 5), machineId: MACHINE, accountId: 'account-one', model: 'gpt-6-sol', inputTokens }));
    reading(9, 20);
  }
}

async function plantHome(home: Home): Promise<void> {
  await mkdir(home.claude, { recursive: true });
  await mkdir(path.join(home.codex, 'sessions'), { recursive: true });
  await home.withStore(plantUsage);
  // The first-run notice was shown already, so standard error has no line of it.
  await writeFile(path.join(home.store, '.first-run-notice'), 'shown\n');
}

// A command that scans first says so on standard error, which is not what is asked here: --no-scan leaves those lines out.
const commands: Array<[title: string, argsIn: (home: Home) => string[]]> = [
  ['report', () => ['report', '--no-scan']],
  ['quota', () => ['quota', '--no-scan']],
  ['rate', () => ['rate', '--no-scan']],
  ['drift', () => ['drift', '--no-scan']],
  ['receipt', (home) => {
    const id = /r-[0-9a-f]{24}/.exec(home.run(['report', '--no-scan']).stdout)?.[0];
    assert.ok(id, 'report saved no receipt');
    return ['receipt', id];
  }],
  ['scan --json', () => ['scan', '--json']],
  ['doctor', () => ['doctor']],
  ['export', () => ['export', '--format', 'json']],
];

// With a reader the command prints, exits 0 and says nothing on standard error, so what a case sees comes of the reader.
function assertPrints(home: Home, args: string[]): void {
  const whole = home.run(args);
  assert.deepEqual([whole.status, whole.stderr], [0, ''], 'with a reader');
  assert.ok(whole.stdout.length > 1, 'with a reader, nothing was printed');
}

// Standard output is a pipe whose reading end is closed before the command has started to write.
async function runWithoutReader(home: Home, args: string[]): Promise<Pick<Ran, 'status' | 'stderr'>> {
  const child = spawn(process.execPath, [bin, ...args], { env: spawnEnv(environmentOf(home.root)), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.destroy();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  // Generous on purpose: a command that never ends is stopped by its pid, and its exit code is then none.
  const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status) => resolve({ status, stderr }));
    });
  } finally { clearTimeout(timer); }
}

// A stand-in loaded before the command: every write to standard output fails with the code, by the stream's own path.
async function failingOutput(home: Home, code: string): Promise<NodeJS.ProcessEnv> {
  const file = path.join(home.root, `output-${code}.mjs`);
  await writeFile(file, `const fail = (done) => done(Object.assign(new Error('write ${code}'), { code: '${code}', syscall: 'write' }));
process.stdout._write = (chunk, encoding, done) => fail(done);
process.stdout._writev = (chunks, done) => fail(done);
`);
  return { NODE_OPTIONS: `--import ${pathToFileURL(file).href}` };
}

for (const [title, argsIn] of commands) {
  test(`C6: ${title} ends quietly when its reader has closed the pipe`, async () => {
    await withHome(async (home) => {
      await plantHome(home);
      const args = argsIn(home);
      assertPrints(home, args);
      const { status, stderr } = await runWithoutReader(home, args);
      assert.deepEqual([status, stderr], [0, '']);
    });
  });

  test(`C6: ${title} ends quietly when its output is no longer connected`, async () => {
    await withHome(async (home) => {
      await plantHome(home);
      const args = argsIn(home);
      assertPrints(home, args);
      const { status, stderr } = home.run(args, await failingOutput(home, 'ENOTCONN'));
      assert.deepEqual([status, stderr], [0, '']);
    });
  });

  test(`C6: ${title} still reports another write error, in one line`, async () => {
    await withHome(async (home) => {
      await plantHome(home);
      const args = argsIn(home);
      assertPrints(home, args);
      const { status, stderr } = home.run(args, await failingOutput(home, 'ENOSPC'));
      assert.notEqual(status, 0);
      assert.match(stderr, /^\S[^\n]*\n$/, 'not one line on standard error');
    });
  });
}
