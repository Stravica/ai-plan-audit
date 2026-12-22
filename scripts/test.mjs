// Date tests that turn an instant into a day, week, or month must name timeZone or set TZ in a child process.
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function runNode(args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

runNode(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.test.json']);
runNode(['scripts/build.mjs']);

async function findTests(folder) {
  const entries = await readdir(folder, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) return findTests(target);
    return entry.name.endsWith('.test.js') ? [target] : [];
  }));
  return nested.flat();
}

const tests = await findTests(path.join('dist-test', 'packages'));
// Every test process, and every CLI child it spawns, loads the network guard: no connection to a non-loopback host.
const networkGuard = `--import ${pathToFileURL(path.resolve('packages', 'cli', 'test', 'process-network-guard.mjs')).href}`;
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, networkGuard].filter(Boolean).join(' ');
// CI sets AIPLANAUDIT_UPDATE_CHECK=off for each workflow; no runner inherits it or DO_NOT_TRACK, so CI and a local run
// run the same suite. Each test sets an opt-out for its own child where it means one.
delete process.env.AIPLANAUDIT_UPDATE_CHECK;
delete process.env.DO_NOT_TRACK;
runNode(['--test', '--test-concurrency=1', ...tests]);
runNode(['--test', '--test-concurrency=1', 'services/aggregate/src/index.test.js']);
runNode(['--test', '--test-concurrency=1', 'scripts/maintainer-check.test.mjs']);
runNode(['--test', '--test-concurrency=1', 'scripts/install-matrix.test.mjs']);
