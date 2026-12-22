import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { access, chmod, link, mkdir, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { afterEach } from 'node:test';
import { pathToFileURL } from 'node:url';
import { installRecordPath, type StatuslineInstallRecord } from '../../engine/src/statusline/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { prepareCursorFixture } from './cursor-fixture.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const engineUrl = pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href;
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX signals and modes' : false };
const windowsOnly = { skip: process.platform !== 'win32' ? 'Windows opens folders by lstat only' : false };
const COPIES = 'vendor-copies';
const children = new Set<ChildProcess>();

// A failed assertion must not leave a paused child behind.
afterEach(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  children.clear();
});

function track(child: ChildProcess): ChildProcess {
  children.add(child);
  return child;
}

interface Layout {
  root: string;
  data: string;
  tmp: string;
  cursorHome: string;
  codexHome: string;
  env: NodeJS.ProcessEnv;
}

async function layout(root: string): Promise<Layout> {
  const fixture = await prepareCursorFixture(root);
  const tmp = path.join(root, 'tmp');
  await mkdir(tmp, { recursive: true });
  const data = fixture.env.AIPLANAUDIT_HOME as string;
  return {
    root, data, tmp, cursorHome: fixture.cursorHome, codexHome: fixture.env.CODEX_HOME as string,
    env: { ...fixture.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, TZ: 'UTC' },
  };
}

// Every file under a folder, as paths relative to it ([] when the folder is absent).
function filesUnder(folder: string): string[] {
  if (!existsSync(folder)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      out.push(path.relative(folder, target));
      if (entry.isDirectory()) walk(target);
    }
  };
  walk(folder);
  return out.sort();
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(env) });
}

async function waitFor<T>(probe: () => T | undefined, child: ChildProcess, what: string, limitMs = 20_000): Promise<T> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`child ended before ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// A child scan of the Cursor fixture that pauses, holding its copy, until it is signalled or a go file appears.
function pausedCursorChild(input: Layout, mode: 'scan' | 'reader', ready: string, go: string): ChildProcess {
  const script = `
    import { existsSync, writeFileSync } from 'node:fs';
    const engine = await import(${JSON.stringify(engineUrl)});
    const pause = async () => {
      writeFileSync(${JSON.stringify(ready)}, 'ready');
      while (!existsSync(${JSON.stringify(go)})) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const storeReadOptions = { afterCopyAttempt: pause, dataFolder: ${JSON.stringify(input.data)} };
    if (${JSON.stringify(mode)} === 'scan') {
      const store = await engine.openStore({});
      try {
        await store.transaction(async () => {
          const summary = await engine.scanCursor(store, process.env, undefined, { home: ${JSON.stringify(input.cursorHome)}, storeReadOptions });
          process.stdout.write(JSON.stringify({ conversations: summary.conversations, failedCopies: summary.failedCopies }));
        });
      } finally { await store.close(); }
    } else {
      const result = await engine.readCursorConversations(${JSON.stringify(input.cursorHome)}, storeReadOptions);
      process.stdout.write(JSON.stringify({ conversations: result.conversations.length, failedCopy: result.failedCopy }));
    }
  `;
  return track(spawn(process.execPath, ['--input-type=module', '-e', script], { env: input.env, stdio: ['ignore', 'pipe', 'pipe'] }));
}

function copyLocations(input: Layout, name: string): string[] {
  return [...filesUnder(input.tmp).map((file) => path.join(input.tmp, file)),
    ...filesUnder(path.join(input.data, COPIES)).map((file) => path.join(input.data, COPIES, file))]
    .filter((file) => path.basename(file) === name);
}

async function interruptedCursorScan(signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): Promise<string[]> {
  let afterSignal: string[] = [];
  await withTempFolder(async (root) => {
    const input = await layout(root);
    const ready = path.join(root, 'ready');
    const child = pausedCursorChild(input, 'scan', ready, path.join(root, 'never'));
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const exited = once(child, 'exit');
    await waitFor(() => existsSync(ready) ? true : undefined, child, 'the paused copy');
    const copies = copyLocations(input, 'state.vscdb');
    assert.equal(copies.length, 1, `one copy while paused: ${copies.join(', ')}`);
    child.kill(signal);
    const [code, endedBy] = await exited as [number | null, NodeJS.Signals | null];
    assert.equal(code, null, stderr);
    assert.equal(endedBy, signal);
    assert.deepEqual(filesUnder(input.tmp), [], 'nothing is left in the temp folder');
    afterSignal = filesUnder(path.join(input.data, COPIES));
    for (const file of afterSignal) {
      const details = statSync(path.join(input.data, COPIES, file));
      assert.equal(details.mode & 0o777, details.isDirectory() ? 0o700 : 0o600, `mode of the kept ${file}`);
    }
    const next = runCli(['scan', '--vendor', 'cursor', '--json'], input.env);
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual(filesUnder(path.join(input.data, COPIES)), [], 'the next run leaves nothing in the copies sub-folder');
    assert.deepEqual(filesUnder(input.tmp), []);
  });
  return afterSignal;
}

test('(a) a scan interrupted by SIGINT during the Cursor copy leaves nothing in the temp folder and ends by SIGINT', posixOnly, async () => {
  const afterSignal = await interruptedCursorScan('SIGINT');
  assert.deepEqual(afterSignal, [], 'SIGINT removes the run\'s own copy before exit');
});

test('(b) SIGKILL of a child scan leaves the Cursor copy only inside the copies sub-folder, and the next run removes it', posixOnly, async () => {
  const afterSignal = await interruptedCursorScan('SIGKILL');
  assert.ok(afterSignal.some((file) => path.basename(file) === 'state.vscdb'), `copy kept inside D only: ${afterSignal.join(', ')}`);
});

test('(c) SIGKILL during the Codex logs copy leaves nothing in the temp folder, and the next run removes the copy', posixOnly, async () => {
  await withTempFolder(async (root) => {
    const input = await layout(root);
    await mkdir(path.join(input.codexHome, 'sessions'), { recursive: true });
    const require = createRequire(import.meta.url);
    const Sqlite = require('better-sqlite3') as new (file: string) => {
      exec(sql: string): void; prepare(sql: string): { run(...values: unknown[]): void }; close(): void;
      transaction(work: () => void): () => void;
    };
    const logs = new Sqlite(path.join(input.codexHome, 'logs_2.sqlite'));
    logs.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY, thread_id TEXT, service_tier TEXT); CREATE TABLE pad(b BLOB)');
    logs.prepare('INSERT INTO logs(thread_id, service_tier) VALUES (?, ?)').run('main', 'flex');
    const pad = logs.prepare('INSERT INTO pad VALUES (randomblob(?))');
    logs.transaction(() => { for (let index = 0; index < 192; index += 1) pad.run(1024 * 1024); })();
    logs.close();
    let caught = false;
    for (let attempt = 0; attempt < 5 && !caught; attempt += 1) {
      const child = track(spawn(process.execPath, [bin, 'scan', '--vendor', 'codex'], { env: spawnEnv(input.env), stdio: 'ignore' }));
      const exited = once(child, 'exit');
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        if (copyLocations(input, 'logs_2.sqlite').length > 0) { child.kill('SIGKILL'); caught = true; break; }
        await new Promise((resolve) => setImmediate(resolve));
      }
      await exited;
    }
    assert.ok(caught, 'the kill landed while the copy existed');
    assert.deepEqual(filesUnder(input.tmp), [], 'nothing is left in the temp folder');
    assert.ok(filesUnder(path.join(input.data, COPIES)).length > 0, 'the copy is left only inside the copies sub-folder');
    const next = runCli(['scan', '--vendor', 'codex', '--json'], input.env);
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual(filesUnder(path.join(input.data, COPIES)), []);
    assert.deepEqual(filesUnder(input.tmp), []);
  });
});

test('(d) two scans at once both succeed and neither removes the other\'s copy', async () => {
  await withTempFolder(async (root) => {
    const input = await layout(root);
    const ready = path.join(root, 'ready');
    const go = path.join(root, 'go');
    const child = pausedCursorChild(input, 'reader', ready, go);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const exited = once(child, 'exit');
    await waitFor(() => existsSync(ready) ? true : undefined, child, 'the paused copy');
    const [held] = copyLocations(input, 'state.vscdb');
    assert.ok(held);
    assert.ok(held.startsWith(path.join(input.data, COPIES) + path.sep), `the copy is inside the copies sub-folder: ${held}`);
    const heldSize = statSync(held).size;

    const other = runCli(['scan', '--json'], input.env);
    assert.equal(other.status, 0, other.stderr);
    const cursor = (JSON.parse(other.stdout) as { vendors: Array<{ vendor: string; conversations?: number; failedCopies?: number }> })
      .vendors.find((vendor) => vendor.vendor === 'cursor');
    assert.equal(cursor?.conversations, 4);
    assert.equal(cursor?.failedCopies, 0);
    await access(held);
    assert.equal(statSync(held).size, heldSize, 'the other scan left the held copy alone');

    await writeFile(go, 'go');
    const [code] = await exited as [number | null];
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { conversations: 4, failedCopy: false });
    assert.deepEqual(filesUnder(path.join(input.data, COPIES)), []);
    assert.deepEqual(filesUnder(input.tmp), []);
  });
});

test('(e) the copies sub-folder is 0700 and each copy in it is 0600', posixOnly, async () => {
  const engine = await import(engineUrl) as {
    readCursorConversations(home: string, options: Record<string, unknown>): Promise<{ conversations: unknown[]; failedCopy: boolean }>;
  };
  await withTempFolder(async (root) => {
    const input = await layout(root);
    const modes: Record<string, number> = {};
    const result = await engine.readCursorConversations(input.cursorHome, {
      dataFolder: input.data,
      afterCopyAttempt: async () => {
        const parent = path.join(input.data, COPIES);
        modes[COPIES] = (await stat(parent)).mode & 0o777;
        for (const run of await readdir(parent)) {
          modes.run = (await stat(path.join(parent, run))).mode & 0o777;
          for (const file of await readdir(path.join(parent, run))) modes[file] = (await stat(path.join(parent, run, file))).mode & 0o777;
        }
      },
    });
    assert.equal(result.failedCopy, false);
    assert.deepEqual(modes, { [COPIES]: 0o700, run: 0o700, [MARKER]: 0o600, 'state.vscdb': 0o600, 'state.vscdb-wal': 0o600, 'state.vscdb-shm': 0o600 });
    assert.deepEqual(filesUnder(input.tmp), []);
  });
});

test('(f) no room for the copy: one plain line naming no path, non-zero exit, nothing partial left', async () => {
  const engine = await import(engineUrl) as {
    openStore(options: { storeOverride: string }): Promise<{ records(): unknown[]; close(): Promise<void> }>;
  };
  await withTempFolder(async (root) => {
    const input = await layout(root);
    await mkdir(input.codexHome, { recursive: true });
    const require = createRequire(import.meta.url);
    const Sqlite = require('better-sqlite3') as new (file: string) => { exec(sql: string): void; close(): void };
    const logs = new Sqlite(path.join(input.codexHome, 'logs_2.sqlite'));
    logs.exec("CREATE TABLE logs(id INTEGER PRIMARY KEY, thread_id TEXT, service_tier TEXT); INSERT INTO logs(thread_id, service_tier) VALUES ('main', 'flex')");
    logs.close();
    await mkdir(input.data, { recursive: true });
    await writeFile(path.join(input.data, '.first-run-notice'), 'shown\n');
    const env = { ...input.env, AIPLANAUDIT_TEST_COPY_FAILURE: 'ENOSPC' };
    for (const args of [['scan'], ['scan', '--vendor', 'cursor'], ['report']]) {
      const result = runCli(args, env);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.stdout}`);
      assert.equal(result.stdout, '');
      const lines = result.stderr.split('\n').filter((line) => line.length > 0);
      assert.equal(lines.length, 1, result.stderr);
      assert.match(lines[0] as string, /^aiplanaudit: not enough free space in the data folder to copy a vendor database/);
      assert.equal(lines[0]?.includes(path.sep), false, 'the line names no path');
      assert.equal(lines[0]?.includes(root), false);
      assert.deepEqual(filesUnder(path.join(input.data, COPIES)), [], 'no part-copy is left');
      assert.deepEqual(filesUnder(input.tmp), []);
      const store = await engine.openStore({ storeOverride: input.data });
      try { assert.equal(store.records().length, 0, 'no partial records in the store'); } finally { await store.close(); }
    }
  });
});

test('the sweep keeps a live run\'s folder and removes dead and reused-pid run folders the tool made, and nothing else', async () => {
  const engine = await import(engineUrl) as {
    sweepVendorCopies(dataFolder: string): Promise<void>;
    vendorCopyRunLive(name: string): boolean;
  };
  await withTempFolder(async (root) => {
    const parent = path.join(root, COPIES);
    await mkdir(parent);
    const deadPid = finishedPid();
    const start = process.platform === 'linux'
      ? readFileSync('/proc/self/stat', 'utf8').split(') ')[1]?.split(' ')[19] ?? 'x'
      : 'x';
    const live = `${process.pid}-${start}-0123456789abcdef`;
    const dead = `${deadPid}-x-0123456789abcdee`;
    const reused = `${process.pid}-1-0123456789abcded`;
    for (const name of [live, dead, reused]) await plantMarkedRun(parent, name);
    await writeFile(path.join(parent, 'stray'), 'not a run');
    assert.equal(engine.vendorCopyRunLive(live), true);
    assert.equal(engine.vendorCopyRunLive(dead), false);
    assert.equal(engine.vendorCopyRunLive('stray'), false);
    await engine.sweepVendorCopies(root);
    const expected = process.platform === 'linux' ? [live, 'stray'] : [live, reused, 'stray'];
    assert.deepEqual((await readdir(parent)).sort(), expected.sort());
  });
});

// The tool's own run-folder marker, as the copy code writes it.
const MARKER = '.aiplanaudit-run';
const markerText = (name: string): string => `aiplanaudit vendor copy run ${name}\n`;

function finishedPid(): number {
  return Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
}

// A run folder exactly as a killed run of the tool leaves it: marker first, then a part copy.
async function plantMarkedRun(parent: string, name: string): Promise<string> {
  const folder = path.join(parent, name);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(path.join(folder, MARKER), markerText(name), { mode: 0o600 });
  await writeFile(path.join(folder, 'state.vscdb'), 'part copy', { mode: 0o600 });
  return folder;
}

// Every entry under a folder with its type, link target or content, without following links.
function picture(folder: string): string[] {
  if (!existsSync(folder) && !isLink(folder)) return [];
  const out: string[] = [];
  const describe = (target: string, label: string): void => {
    const details = lstatSync(target);
    if (details.isSymbolicLink()) out.push(`${label} -> ${readlinkSync(target)}`);
    else if (details.isDirectory()) {
      out.push(`${label}/ ${(details.mode & 0o777).toString(8)}`);
      for (const entry of readdirSync(target).sort()) describe(path.join(target, entry), path.join(label, entry));
    } else if (details.isFIFO()) out.push(`${label} fifo`);
    else out.push(`${label} = ${readFileSync(target, 'utf8')}`);
  };
  describe(folder, '.');
  return out;
}

function isLink(target: string): boolean {
  try { return lstatSync(target).isSymbolicLink(); } catch { return false; }
}

function statuslineTick(env: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> {
  const script = `
    const engine = await import(${JSON.stringify(engineUrl)});
    const input = { rate_limits: { five_hour: { used_percentage: 10, resets_at: Math.floor(Date.now() / 1000) + 3600 } } };
    await engine.captureStatuslineBytes(Buffer.from(JSON.stringify(input)));
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env });
}

test('(i) the sweep removes only marked dead run folders: a user\'s file, folder, link and unmarked run-named folder stay as they were', posixOnly, async () => {
  await withTempFolder(async (root) => {
    const input = await layout(root);
    const parent = path.join(input.data, COPIES);
    const bait = path.join(root, 'bait');
    await mkdir(path.join(bait, 'inner'), { recursive: true });
    await writeFile(path.join(bait, 'inner', 'keep.txt'), 'bait');
    const deadPid = finishedPid();
    await mkdir(path.join(parent, 'photos'), { recursive: true });
    await writeFile(path.join(parent, 'notes.txt'), 'mine');
    await writeFile(path.join(parent, 'photos', 'cat.jpg'), 'cat');
    await mkdir(path.join(parent, `${deadPid}-x-0123456789abcdef`));
    await writeFile(path.join(parent, `${deadPid}-x-0123456789abcdef`, 'keep.txt'), 'unmarked');
    await mkdir(path.join(parent, `${deadPid}-1-0123456789abcdee`));
    await writeFile(path.join(parent, `${deadPid}-1-0123456789abcdee`, 'state.vscdb'), 'unmarked copy name');
    await symlink(bait, path.join(parent, 'link'));
    await symlink(bait, path.join(parent, `${deadPid}-x-0123456789abcded`));
    const user = picture(parent);
    const baitBefore = picture(bait);
    const steps: Array<[string, () => ReturnType<typeof spawnSync>]> = [
      ['scan --vendor claude', () => runCli(['scan', '--vendor', 'claude', '--json'], input.env)],
      ['scan', () => runCli(['scan', '--json'], input.env)],
      ['statusline tick', () => statuslineTick(input.env)],
    ];
    for (const [label, step] of steps) {
      const dead = await plantMarkedRun(parent, `${deadPid}-x-00000000000000aa`);
      const result = step();
      assert.equal(result.status, 0, `${label}: ${String(result.stderr)}`);
      assert.equal(existsSync(dead), false, `${label}: the marked dead run folder is removed`);
      assert.deepEqual(picture(parent), user, `${label}: nothing the tool did not make is touched`);
      assert.deepEqual(picture(bait), baitBefore, `${label}: the link target is untouched`);
    }
  });
});

test('(j) vendor-copies as a file or a link: nothing removed, one plain line for the copy, the vendors needing no copy still scan', posixOnly, async () => {
  for (const kind of ['file', 'link'] as const) {
    await withTempFolder(async (root) => {
      const input = await layout(root);
      const entry = path.join(input.data, COPIES);
      const bait = path.join(root, 'bait');
      await mkdir(path.join(bait, 'photos'), { recursive: true });
      await writeFile(path.join(bait, 'photos', 'cat.jpg'), 'cat');
      await plantMarkedRun(bait, `${finishedPid()}-x-00000000000000ab`);
      await writeFile(path.join(input.data, '.first-run-notice'), 'shown\n');
      await mkdir(path.join(input.codexHome, 'sessions'), { recursive: true });
      if (kind === 'file') await writeFile(entry, 'mine');
      else await symlink(bait, entry);
      const before = picture(entry);
      const baitBefore = picture(bait);
      const full = runCli(['scan'], input.env);
      assert.equal(full.status, 3, `${kind}: ${full.stdout}`);
      const lines = full.stderr.split('\n').filter((line) => line.length > 0);
      assert.equal(lines.length, 1, full.stderr);
      assert.match(lines[0] as string, /^aiplanaudit: cannot make database copies in the data folder\. The copy folder is blocked or has changed\. Nothing was saved\. Check the folder and retry\.$/);
      assert.equal(lines[0]?.includes(path.sep), false, 'the line names no path');
      for (const args of [['scan', '--vendor', 'claude', '--json'], ['scan', '--vendor', 'codex', '--json']]) {
        const other = runCli(args, input.env);
        assert.equal(other.status, 0, `${kind} ${args.join(' ')}: ${other.stderr}`);
        assert.equal((JSON.parse(other.stdout) as { vendors: Array<{ vendor: string }> }).vendors[0]?.vendor, args[2]);
      }
      assert.equal(statuslineTick(input.env).status, 0);
      assert.deepEqual(picture(entry), before, `${kind}: the entry is left as it was`);
      assert.deepEqual(picture(bait), baitBefore, `${kind}: nothing behind it is touched`);
    });
  }
});

test('(k) a wide copies sub-folder is tightened to 0700 only when it holds nothing but marked run folders', posixOnly, async () => {
  await withTempFolder(async (root) => {
    const input = await layout(root);
    const parent = path.join(input.data, COPIES);
    await mkdir(parent, { recursive: true });
    await chmod(parent, 0o755);
    await writeFile(path.join(parent, 'notes.txt'), 'mine');
    const withUserFile = runCli(['scan', '--vendor', 'cursor', '--json'], input.env);
    assert.equal(withUserFile.status, 0, withUserFile.stderr);
    assert.equal(statSync(parent).mode & 0o777, 0o755, 'left as it was while a user file is in it');
    assert.deepEqual(picture(parent), ['./ 755', 'notes.txt = mine']);
    await import('node:fs/promises').then(({ unlink }) => unlink(path.join(parent, 'notes.txt')));
    await plantMarkedRun(parent, `${finishedPid()}-x-00000000000000ac`);
    const onlyRuns = runCli(['scan', '--vendor', 'cursor', '--json'], input.env);
    assert.equal(onlyRuns.status, 0, onlyRuns.stderr);
    assert.equal(statSync(parent).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(parent), []);
  });
});

// A child that swaps the copies sub-folder for a link to bait right after the code first opens or checks it, then sweeps or copies.
function swapChild(input: Layout, bait: string, mode: 'sweep' | 'copy'): ReturnType<typeof spawnSync> {
  const parent = path.join(input.data, COPIES);
  const script = `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const require = createRequire(import.meta.url);
    const fs = require('node:fs');
    const fsp = require('node:fs/promises');
    const { renameSync, symlinkSync } = fs;
    const parent = ${JSON.stringify(parent)};
    let swapped = false;
    const swap = () => { swapped = true; renameSync(parent, parent + '-moved'); symlinkSync(${JSON.stringify(bait)}, parent); };
    const hook = (owner, key) => {
      const original = owner[key];
      owner[key] = function (target, ...rest) {
        if (swapped || typeof target !== 'string' || path.resolve(target) !== parent) return original.call(this, target, ...rest);
        const result = original.call(this, target, ...rest);
        if (result && typeof result.then === 'function') return result.then((value) => { swap(); return value; });
        swap();
        return result;
      };
    };
    for (const key of ['lstatSync', 'statSync', 'openSync', 'readdirSync', 'opendirSync']) hook(fs, key);
    for (const key of ['lstat', 'stat', 'open', 'readdir', 'opendir']) hook(fsp, key);
    syncBuiltinESMExports();
    const engine = await import(${JSON.stringify(engineUrl)});
    let outcome = 'done';
    try {
      if (${JSON.stringify(mode)} === 'sweep') await engine.sweepVendorCopies(${JSON.stringify(input.data)});
      else outcome = String((await engine.readCursorConversations(${JSON.stringify(input.cursorHome)}, { dataFolder: ${JSON.stringify(input.data)} })).conversations.length);
    } catch (error) { outcome = error.message; }
    process.stdout.write(JSON.stringify({ swapped, outcome }));
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: input.env });
}

test('(l) vendor-copies swapped for a link after it is first opened: the sweep and the copy touch nothing behind the link', posixOnly, async () => {
  for (const mode of ['sweep', 'copy'] as const) {
    await withTempFolder(async (root) => {
      const input = await layout(root);
      const parent = path.join(input.data, COPIES);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await chmod(parent, 0o700);
      const deadPid = finishedPid();
      const leftover = await plantMarkedRun(parent, `${deadPid}-x-00000000000000ad`);
      const bait = path.join(root, 'bait');
      await mkdir(bait, { mode: 0o755 });
      await chmod(bait, 0o755);
      await writeFile(path.join(bait, 'notes.txt'), 'mine');
      await plantMarkedRun(bait, `${deadPid}-x-00000000000000ae`);
      const baitBefore = picture(bait);
      const result = swapChild(input, bait, mode);
      assert.equal(result.status, 0, String(result.stderr));
      const { swapped, outcome } = JSON.parse(String(result.stdout)) as { swapped: boolean; outcome: string };
      assert.equal(swapped, true, `${mode}: the swap happened`);
      assert.equal(isLink(parent), true);
      assert.deepEqual(picture(bait), baitBefore, `${mode}: nothing behind the link is touched (${outcome})`);
      // The finished copy is opened read-only by its path, so after the swap that read fails safe (0 conversations) on Linux;
      // elsewhere the re-check refuses the run folder with the plain line.
      if (mode === 'copy') assert.ok(/^[04]$/.test(outcome) || /^cannot make database copies in the data folder/.test(outcome), outcome);
      if (process.platform === 'linux') {
        assert.equal(existsSync(path.join(`${parent}-moved`, path.basename(leftover))), false, 'the sweep worked beneath the folder it opened');
        assert.deepEqual(readdirSync(`${parent}-moved`), [], 'the run folder was made and removed beneath the folder it opened');
      }
    });
  }
});

test('(m) a run folder without a start time whose pid is alive is kept only while its marker is younger than 24 hours', async () => {
  const engine = await import(engineUrl) as { sweepVendorCopies(dataFolder: string): Promise<void> };
  await withTempFolder(async (root) => {
    const parent = path.join(root, COPIES);
    await mkdir(parent);
    const hour = 60 * 60;
    const now = Date.now() / 1000;
    const ages: Array<[string, number]> = [
      [`${process.pid}-x-000000000000000a`, 0],
      [`${process.pid}-x-000000000000000b`, 23 * hour],
      [`${process.pid}-x-000000000000000c`, 25 * hour],
      ['1-x-000000000000000d', 30 * 24 * hour],
    ];
    for (const [name, age] of ages) {
      const folder = await plantMarkedRun(parent, name);
      await utimes(path.join(folder, MARKER), now - age, now - age);
    }
    await engine.sweepVendorCopies(root);
    assert.deepEqual((await readdir(parent)).sort(), [`${process.pid}-x-000000000000000a`, `${process.pid}-x-000000000000000b`]);
  });
});

// Loaded into a CLI child: fails making a run folder ('make') or opening a copy for writing ('write') with the given code.
const FAULT_PRELOAD = `
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const kind = process.env.TEST_COPY_FAULT_KIND;
const code = process.env.TEST_COPY_FAULT_CODE;
const runName = /^\\d+-(\\d+|x)-[0-9a-f]{16}$/;
const copyName = /^(state\\.vscdb|logs_2\\.sqlite)$/;
const fault = () => Object.assign(new Error('injected ' + code), { code });
const hits = (target, flags) => typeof target === 'string' && (kind === 'make'
  ? runName.test(path.basename(target)) : copyName.test(path.basename(target)) && flags === 'wx');
for (const [owner, key, isAsync] of [[fs, 'mkdirSync', false], [fsp, 'mkdir', true], [fs, 'openSync', false], [fsp, 'open', true]]) {
  const original = owner[key];
  const forMake = key.startsWith('mkdir');
  owner[key] = function (target, flags, ...rest) {
    if ((kind === 'make') === forMake && hits(target, flags)) {
      if (isAsync) return Promise.reject(fault());
      throw fault();
    }
    return original.call(this, target, flags, ...rest);
  };
}
syncBuiltinESMExports();
`;

async function codexLogs(codexHome: string): Promise<void> {
  await mkdir(path.join(codexHome, 'sessions'), { recursive: true });
  const require = createRequire(import.meta.url);
  const Sqlite = require('better-sqlite3') as new (file: string) => { exec(sql: string): void; close(): void };
  const logs = new Sqlite(path.join(codexHome, 'logs_2.sqlite'));
  logs.exec("CREATE TABLE logs(id INTEGER PRIMARY KEY, thread_id TEXT, service_tier TEXT); INSERT INTO logs(thread_id, service_tier) VALUES ('main', 'flex')");
  logs.close();
}

test('(n) a failure making or writing the copy in the data folder is one plain line and a failed scan for both readers', posixOnly, async () => {
  await withTempFolder(async (root) => {
    const input = await layout(root);
    await codexLogs(input.codexHome);
    await mkdir(input.data, { recursive: true });
    await writeFile(path.join(input.data, '.first-run-notice'), 'shown\n');
    const preload = path.join(root, 'fault.mjs');
    await writeFile(preload, FAULT_PRELOAD);
    for (const vendor of ['cursor', 'codex']) {
      for (const kind of ['make', 'write']) {
        for (const code of ['EROFS', 'EACCES', 'EIO']) {
          const env = { ...input.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`, TEST_COPY_FAULT_KIND: kind, TEST_COPY_FAULT_CODE: code };
          const result = runCli(['scan', '--vendor', vendor], env);
          const label = `${vendor} ${kind} ${code}`;
          assert.equal(result.status, 3, `${label}: ${result.stdout}${result.stderr}`);
          const lines = result.stderr.split('\n').filter((line) => line.length > 0);
          assert.equal(lines.length, 1, `${label}: ${result.stderr}`);
          assert.equal(lines[0], `aiplanaudit: cannot write database copies in the data folder (${code}); nothing was saved. Check that the data folder can be written and run the scan again.`, label);
          assert.deepEqual(filesUnder(path.join(input.data, COPIES)), [], `${label}: nothing partial left`);
        }
      }
    }
  });
});

test('(o) a vendor-side read failure keeps today\'s wording and outcome', posixOnly, async (context) => {
  if (process.getuid?.() === 0) { context.skip('root reads unreadable files'); return; }
  await withTempFolder(async (root) => {
    const input = await layout(root);
    await codexLogs(input.codexHome);
    await mkdir(input.data, { recursive: true });
    await writeFile(path.join(input.data, '.first-run-notice'), 'shown\n');
    const cursorDatabase = path.join(input.cursorHome, 'User', 'globalStorage', 'state.vscdb');
    const codexDatabase = path.join(input.codexHome, 'logs_2.sqlite');
    await chmod(cursorDatabase, 0o000);
    await chmod(codexDatabase, 0o000);
    try {
      const cursor = runCli(['scan', '--vendor', 'cursor', '--json'], input.env);
      assert.equal(cursor.status, 0, cursor.stderr);
      assert.equal((JSON.parse(cursor.stdout) as { vendors: Array<{ failedCopies: number }> }).vendors[0]?.failedCopies, 1);
      const codex = runCli(['scan', '--vendor', 'codex', '--json'], input.env);
      assert.equal(codex.status, 0, codex.stderr);
      assert.equal((JSON.parse(codex.stdout) as { vendors: Array<{ busyLogs: number }> }).vendors[0]?.busyLogs, 1);
    } finally {
      await chmod(cursorDatabase, 0o600);
      await chmod(codexDatabase, 0o600);
    }
    const logs = path.join(input.cursorHome, 'logs');
    await mkdir(logs, { recursive: true });
    await chmod(logs, 0o000);
    try {
      const unreadable = runCli(['scan', '--vendor', 'cursor'], input.env);
      assert.equal(unreadable.status, 3);
      assert.equal(unreadable.stderr.trim(), `aiplanaudit: Cursor source cannot be read: ${input.cursorHome} (EACCES)`);
    } finally {
      await chmod(logs, 0o700);
    }
    assert.deepEqual(filesUnder(path.join(input.data, COPIES)), []);
  });
});

test('(p) a scan interrupted by SIGTERM during the Cursor copy removes the run\'s copy and ends by SIGTERM', posixOnly, async () => {
  const afterSignal = await interruptedCursorScan('SIGTERM');
  assert.deepEqual(afterSignal, [], 'SIGTERM removes the run\'s own copy before exit');
});

interface SweepEngine {
  sweepVendorCopies(dataFolder: string): Promise<void>;
  readCursorConversations(home: string, options: Record<string, unknown>): Promise<unknown>;
}

// Bait inside the test's own temp tree: a folder with a sub-folder and files, and a lone file.
async function plantBait(root: string): Promise<{ folder: string; file: string; before: string[] }> {
  const folder = path.join(root, 'bait');
  await mkdir(path.join(folder, 'sub'), { recursive: true });
  await writeFile(path.join(folder, 'keep.txt'), 'bait');
  await writeFile(path.join(folder, 'sub', 'deep.txt'), 'deep');
  const file = path.join(root, 'bait-file.txt');
  await writeFile(file, 'bait file');
  return { folder, file, before: [...picture(folder), ...picture(file)] };
}

const baitNow = (bait: { folder: string; file: string }): string[] => [...picture(bait.folder), ...picture(bait.file)];

function liveStart(): string {
  return process.platform === 'linux' ? readFileSync('/proc/self/stat', 'utf8').split(') ')[1]?.split(' ')[19] ?? 'x' : 'x';
}

test('(A1) links in vendor-copies are left as they are and never followed', posixOnly, async () => {
  const engine = await import(engineUrl) as SweepEngine;
  await withTempFolder(async (root) => {
    const bait = await plantBait(root);
    const parent = path.join(root, 'data', COPIES);
    await mkdir(parent, { recursive: true });
    await symlink(bait.folder, path.join(parent, `${finishedPid()}-1-0123456789abcdef`));
    await symlink(bait.folder, path.join(parent, 'userlink'));
    await symlink(bait.file, path.join(parent, 'filelink'));
    const before = picture(parent);
    await engine.sweepVendorCopies(path.join(root, 'data'));
    assert.deepEqual(picture(parent), before, 'the three links stay');
    assert.deepEqual(baitNow(bait), bait.before);
  });
});

test('(A2) a link carrying a live run\'s name is kept and not followed', posixOnly, async () => {
  const engine = await import(engineUrl) as SweepEngine;
  await withTempFolder(async (root) => {
    const bait = await plantBait(root);
    const parent = path.join(root, 'data', COPIES);
    await mkdir(parent, { recursive: true });
    await symlink(bait.folder, path.join(parent, `${process.pid}-${liveStart()}-0123456789abcdef`));
    const before = picture(parent);
    await engine.sweepVendorCopies(path.join(root, 'data'));
    assert.deepEqual(picture(parent), before);
    assert.deepEqual(baitNow(bait), bait.before);
  });
});

test('(A3) links inside a dead run folder: nothing is unlinked and no target is touched, marked or not', posixOnly, async () => {
  await withTempFolder(async (root) => {
    const bait = await plantBait(root);
    const parent = path.join(root, 'data', COPIES);
    const deadPid = finishedPid();
    for (const [name, marked] of [[`${deadPid}-x-00000000000000a1`, true], [`${deadPid}-x-00000000000000a2`, false]] as const) {
      const folder = path.join(parent, name);
      if (marked) await plantMarkedRun(parent, name);
      else await mkdir(folder, { recursive: true });
      await import('node:fs/promises').then(({ rm }) => rm(path.join(folder, 'state.vscdb'), { force: true }));
      await symlink(bait.folder, path.join(folder, 'dirlink'));
      await symlink(bait.file, path.join(folder, 'state.vscdb'));
      await link(bait.file, path.join(folder, 'logs_2.sqlite'));
    }
    // A FIFO where the marker belongs must not stall the sweep.
    const fifoRun = path.join(parent, `${deadPid}-x-00000000000000a3`);
    await mkdir(fifoRun);
    assert.equal(spawnSync('mkfifo', [path.join(fifoRun, MARKER)]).status, 0);
    const before = picture(parent);
    const sweep = spawnSync(process.execPath, ['--input-type=module', '-e',
      `await (await import(${JSON.stringify(engineUrl)})).sweepVendorCopies(${JSON.stringify(path.join(root, 'data'))});`], { timeout: 10_000 });
    assert.equal(sweep.status, 0, `the sweep finished: ${String(sweep.error ?? sweep.stderr)}`);
    assert.equal(lstatSync(path.join(fifoRun, MARKER)).isFIFO(), true);
    assert.deepEqual(picture(parent), before, 'every run folder is left whole');
    assert.deepEqual(baitNow(bait), bait.before);
    assert.equal(statSync(bait.file).nlink, 3, 'both hard links remain');
  });
});

test('(B1) vendor-copies that is itself a link: the sweep returns at once and removes nothing', posixOnly, async () => {
  const engine = await import(engineUrl) as SweepEngine;
  await withTempFolder(async (root) => {
    const bait = await plantBait(root);
    await plantMarkedRun(bait.folder, `${finishedPid()}-x-00000000000000b1`);
    const baitBefore = baitNow(bait);
    await mkdir(path.join(root, 'data'));
    await symlink(bait.folder, path.join(root, 'data', COPIES));
    await engine.sweepVendorCopies(path.join(root, 'data'));
    assert.equal(isLink(path.join(root, 'data', COPIES)), true);
    assert.deepEqual(baitNow(bait), baitBefore);
  });
});

test('(B2) vendor-copies that is a link when a copy is needed: the link is not removed or replaced and the copy is refused with the plain line', posixOnly, async () => {
  const engine = await import(engineUrl) as SweepEngine;
  await withTempFolder(async (root) => {
    const input = await layout(root);
    const bait = await plantBait(root);
    await plantMarkedRun(bait.folder, `${finishedPid()}-x-00000000000000b2`);
    const baitBefore = baitNow(bait);
    await mkdir(input.data, { recursive: true });
    await symlink(bait.folder, path.join(input.data, COPIES));
    await assert.rejects(engine.readCursorConversations(input.cursorHome, { dataFolder: input.data }),
      /^CopyFolderBlockedError: cannot make database copies in the data folder\. The copy folder is blocked or has changed\./);
    assert.equal(readlinkSync(path.join(input.data, COPIES)), bait.folder);
    assert.deepEqual(baitNow(bait), baitBefore);
  });
});

// Round B: a copy folder that is left behind is said on stderr and in doctor. These tests match facts only (the copies
// folder's path, the counts as numbers), never a whole sentence, so the final words can change without moving them.

// Loaded into a CLI child: the removal of this process's own run folder fails with EACCES. With a ready file, the Cursor
// copy also holds after its copy file is made, writing the ready file, until the child is signalled.
function removalFaultPreload(ready?: string): string {
  return `
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const runName = /^(\\d+)-(\\d+|x)-[0-9a-f]{16}$/;
const ownRun = (target) => typeof target === 'string' && runName.exec(path.basename(target))?.[1] === String(process.pid);
const rmdirSync = fs.rmdirSync;
fs.rmdirSync = function (target, ...rest) {
  if (ownRun(target)) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
  return rmdirSync.call(this, target, ...rest);
};
const ready = ${JSON.stringify(ready ?? null)};
if (ready) {
  const createReadStream = fs.createReadStream;
  fs.createReadStream = function (source, ...rest) {
    if (typeof source === 'string' && path.basename(source) === 'state.vscdb') {
      fs.writeFileSync(ready, 'ready');
      setInterval(() => {}, 1000);
      return new PassThrough();
    }
    return createReadStream.call(this, source, ...rest);
  };
}
syncBuiltinESMExports();
`;
}

// The stderr lines that name the data folder's copies folder.
function linesNaming(stderr: string, folder: string): string[] {
  return stderr.split(/\r?\n/).filter((line) => line.includes(folder));
}

// The numbers a line carries once the folder's own path is taken out of it.
function numbersIn(line: string, folder: string): number[] {
  return (line.split(folder).join(' ').match(/\d+/g) ?? []).map(Number);
}

async function quietLayout(root: string): Promise<Layout> {
  const input = await layout(root);
  await mkdir(input.data, { recursive: true });
  await writeFile(path.join(input.data, '.first-run-notice'), 'shown\n');
  await codexLogs(input.codexHome);
  return input;
}

// Stdout as a later reader takes it: JSON, CSV or NDJSON parsed, so a change to stdout's shape fails here. Each store has its
// own machine id, so ids are put to one placeholder before two stores' stdout is compared.
function parsedStdout(args: string[], output: string): unknown {
  const stdout = output.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<machine id>');
  if (args.includes('--csv')) return stdout.split(/\r?\n/);
  if (args.includes('--ndjson')) return stdout.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as unknown);
  const document = JSON.parse(stdout) as Record<string, unknown>;
  for (const key of ['generatedAt', 'receiptId']) delete document[key];
  const coverage = document.coverage as Record<string, unknown> | undefined;
  if (coverage) delete coverage.localMachineId;
  return document;
}

const formats = (vendor: string): string[][] => [
  ['scan', '--vendor', vendor, '--json'],
  ['scan', '--vendor', vendor, '--json', '--quiet'],
  ['report', '--vendor', vendor, '--json'],
  ['report', '--vendor', vendor, '--csv'],
  ['report', '--vendor', vendor, '--ndjson', '--quiet'],
];

test('(L1) a copy whose own folder cannot be removed at the end of the read: one stderr line names the copies folder; stdout and the exit code are unchanged', async () => {
  for (const vendor of ['cursor', 'codex']) {
    for (const args of formats(vendor)) {
      await withTempFolder(async (root) => {
        const input = await quietLayout(path.join(root, 'faulted'));
        const twin = await quietLayout(path.join(root, 'twin'));
        const preload = path.join(root, 'remove-fault.mjs');
        await writeFile(preload, removalFaultPreload());
        const label = `${args.join(' ')}`;
        const folder = path.join(input.data, COPIES);
        const result = runCli(args, { ...input.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
        const clean = runCli(args, twin.env);
        assert.equal(clean.status, 0, `${label} without the fault: ${clean.stderr}`);
        assert.equal(readdirSync(folder).length, 1, `${label}: the run's own folder is left behind`);
        assert.equal(linesNaming(result.stderr, folder).length, 1, `${label}: one stderr line names ${folder}: ${result.stderr}`);
        assert.equal(linesNaming(result.stderr, folder)[0], `A database copy could not be removed from ${path.join(folder, readdirSync(folder)[0] as string)}`);
        assert.equal(result.status, clean.status, `${label}: the exit code is unchanged`);
        assert.equal(result.stdout.includes(COPIES), false, `${label}: nothing about the copy reaches stdout`);
        assert.deepEqual(parsedStdout(args, result.stdout), parsedStdout(args, clean.stdout), `${label}: stdout parses as before`);
      });
    }
  }
});

test('(L1) Ctrl-C or SIGTERM while the Cursor copy is held and its folder cannot be removed: one stderr line names the copies folder', posixOnly, async () => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(root);
      const ready = path.join(root, 'ready');
      const preload = path.join(root, 'remove-fault.mjs');
      await writeFile(preload, removalFaultPreload(ready));
      const folder = path.join(input.data, COPIES);
      const child = track(spawn(process.execPath, [bin, 'scan', '--vendor', 'cursor', '--quiet'], {
        env: spawnEnv({ ...input.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` }), stdio: ['ignore', 'pipe', 'pipe'] }));
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      const closed = once(child, 'close');
      await waitFor(() => existsSync(ready) ? true : undefined, child, 'the held copy');
      child.kill(signal);
      const [, endedBy] = await closed as [number | null, NodeJS.Signals | null];
      assert.equal(readdirSync(folder).length, 1, `${signal}: the run's own folder is left behind`);
      assert.equal(linesNaming(stderr, folder).length, 1, `${signal}: one stderr line names ${folder}: ${stderr}`);
      assert.equal(stdout.includes(COPIES), false, `${signal}: nothing about the copy reaches stdout`);
      assert.equal(endedBy, signal, `${signal}: the run still ends by the signal`);
    });
  }
});

interface Leftovers {
  count: number;
  live: number;
  foreignFile: string;
  restore(): Promise<void>;
}

// Run folders the clean-up leaves: one holding a file that is not the tool's own, one whose owner (this test process) is
// alive, and on POSIX one whose folder mode stops its removal; plus one dead run folder the clean-up does remove.
async function plantLeftovers(data: string, withMode: boolean): Promise<Leftovers> {
  const parent = path.join(data, COPIES);
  const deadPid = finishedPid();
  const foreign = await plantMarkedRun(parent, `${deadPid}-x-00000000000000c1`);
  const foreignFile = path.join(foreign, 'notes.txt');
  await writeFile(foreignFile, 'mine');
  await plantMarkedRun(parent, `${process.pid}-x-00000000000000c2`);
  await plantMarkedRun(parent, `${deadPid}-x-00000000000000c4`);
  let locked: string | undefined;
  if (withMode) {
    locked = await plantMarkedRun(parent, `${deadPid}-x-00000000000000c3`);
    await chmod(locked, 0o500);
  }
  return { count: withMode ? 3 : 2, live: 1, foreignFile, async restore() { if (locked) await chmod(locked, 0o700); } };
}

const leftoverCommands = (): string[][] => [['scan', '--vendor', 'claude', '--json'], ...formats('cursor')];

async function leftoverLineCase(withMode: boolean): Promise<void> {
  for (const args of leftoverCommands()) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(path.join(root, 'left'));
      const twin = await quietLayout(path.join(root, 'twin'));
      const planted = await plantLeftovers(input.data, withMode);
      const folder = path.join(input.data, COPIES);
      const label = args.join(' ');
      try {
        const result = runCli(args, input.env);
        const clean = runCli(args, twin.env);
        assert.equal(clean.status, 0, `${label} without leftovers: ${clean.stderr}`);
        assert.equal(readFileSync(planted.foreignFile, 'utf8'), 'mine', `${label}: the foreign file is untouched`);
        assert.equal(readdirSync(folder).length, planted.count, `${label}: the leftovers stay and the dead run folder is removed`);
        const lines = linesNaming(result.stderr, folder);
        assert.equal(lines.length, 1, `${label}: one stderr line names ${folder}: ${result.stderr}`);
        const numbers = numbersIn(lines[0] as string, folder);
        assert.ok(numbers.includes(planted.count), `${label}: the line carries the count ${planted.count}: ${lines[0]}`);
        assert.ok(numbers.includes(planted.live), `${label}: the line carries how many may be live, ${planted.live}: ${lines[0]}`);
        assert.equal(lines[0], `Leftover copy folders: ${planted.count} in ${folder}; possibly from a scan still running: ${planted.live}`);
        assert.equal(result.status, clean.status, `${label}: the exit code is unchanged`);
        assert.equal(result.stdout.includes(COPIES), false, `${label}: nothing about the leftovers reaches stdout`);
        assert.deepEqual(parsedStdout(args, result.stdout), parsedStdout(args, clean.stdout), `${label}: stdout parses as before`);
      } finally {
        await planted.restore();
      }
    });
  }
}

test('(L2) leftover copy folders after the clean-up: one stderr line with their count, how many may be live, and the folder', async () => {
  await leftoverLineCase(false);
});

test('(L2) a leftover copy folder whose mode stops its removal is counted in the same one line', posixOnly, async (context) => {
  if (process.getuid?.() === 0) { context.skip('root removes from read-only folders'); return; }
  await leftoverLineCase(true);
});

test('(L3) a run with nothing left in the copies folder prints no line about it', async () => {
  for (const args of [['scan', '--vendor', 'claude', '--json'], ...formats('cursor'), ...formats('codex')]) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(root);
      const result = runCli(args, input.env);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(linesNaming(result.stderr, path.join(input.data, COPIES)), [], args.join(' '));
      assert.deepEqual(filesUnder(path.join(input.data, COPIES)), [], args.join(' '));
    });
  }
});

test('(L4) with leftover copy folders the statusline hook\'s stdout and exit code are exactly the chained command\'s', async () => {
  await withTempFolder(async (root) => {
    const input = await quietLayout(root);
    const planted = await plantLeftovers(input.data, process.platform !== 'win32' && process.getuid?.() !== 0);
    try {
      const childScript = path.join(root, 'chain.mjs');
      await writeFile(childScript, "let value='';for await(const chunk of process.stdin)value+=chunk;process.stdout.write('CHAIN:'+Buffer.byteLength(value));process.exit(7);\n");
      const previousCommand = `"${process.execPath}" "${childScript}"`;
      const record: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: 'test', fileExisted: true,
        previousStatusLine: '{}', installedStatusLine: '{}', afterHash: 'test', previousCommand, hookCommand: 'aiplanaudit statusline' };
      await writeFile(installRecordPath(input.data), JSON.stringify(record));
      const payload = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: Math.floor(Date.now() / 1000) + 3600 } } });
      const alone = spawnSync(previousCommand, { shell: true, encoding: 'utf8', input: payload });
      assert.equal(alone.status, 7);
      const result = spawnSync(process.execPath, [bin, 'statusline'], { encoding: 'utf8', input: payload, env: spawnEnv(input.env) });
      assert.equal(result.stdout, alone.stdout, 'the hook\'s stdout is the chained command\'s, byte for byte');
      assert.equal(result.status, alone.status, 'the hook\'s exit code is the chained command\'s');
      assert.deepEqual(linesNaming(result.stderr, path.join(input.data, COPIES)), [], 'nothing on the hook\'s stderr is a copy line');
      assert.equal(readFileSync(planted.foreignFile, 'utf8'), 'mine');
    } finally {
      await planted.restore();
    }
  });
});

interface DoctorJson {
  findings: Array<{ kind: string; severity: string; count?: number }>;
  leftoverCopies?: { folder: string; count: number; liveCount: number; folderError?: string; unopenedRuns?: string[] };
}

test('(L5) doctor shows one line for leftover copy folders (count, live count, folder) and a warn finding that --fail-on warn meets', async () => {
  await withTempFolder(async (root) => {
    const input = await quietLayout(root);
    const planted = await plantLeftovers(input.data, false);
    const folder = path.join(input.data, COPIES);
    const text = runCli(['doctor'], input.env);
    assert.equal(text.status, 0, text.stderr);
    const lines = linesNaming(text.stdout, folder).filter((line) => !line.startsWith('Findings:'));
    assert.equal(lines.length, 1, `one doctor line names ${folder}: ${text.stdout}`);
    const numbers = numbersIn(lines[0] as string, folder);
    assert.ok(numbers.includes(planted.count), `the doctor line carries the count ${planted.count}: ${lines[0]}`);
    assert.ok(numbers.includes(planted.live), `the doctor line carries the live count ${planted.live}: ${lines[0]}`);
    assert.equal(lines[0], `Leftover copy folders: ${planted.count}; possibly from a scan still running: ${planted.live}; folder: ${folder}`);
    const json = runCli(['doctor', '--json'], input.env);
    assert.equal(json.status, 0, json.stderr);
    const document = JSON.parse(json.stdout) as DoctorJson;
    assert.deepEqual(document.leftoverCopies, { folder, count: planted.count, liveCount: planted.live });
    const finding = document.findings.find((entry) => entry.kind === 'leftoverCopies');
    assert.equal(finding?.severity, 'warn', `a leftoverCopies finding at warn: ${json.stdout}`);
    assert.equal(finding.count, planted.count);
    assert.equal((finding as { detail?: string } | undefined)?.detail, 'Database copy folders remain in the vendor-copies sub-folder of the data folder');
    const failOn = runCli(['doctor', '--fail-on', 'warn'], input.env);
    assert.equal(failOn.status, 2, 'doctor --fail-on warn exits 2 with leftover copy folders');
    assert.equal(readFileSync(planted.foreignFile, 'utf8'), 'mine', 'doctor removes nothing');
  });
});

test('(L5) doctor with no leftover copy folder has no leftover finding', async () => {
  await withTempFolder(async (root) => {
    const input = await quietLayout(root);
    const json = runCli(['doctor', '--json'], input.env);
    assert.equal(json.status, 0, json.stderr);
    const document = JSON.parse(json.stdout) as DoctorJson;
    assert.equal(document.findings.some((entry) => entry.kind === 'leftoverCopies'), false, json.stdout);
    assert.equal(document.leftoverCopies?.count, 0, `doctor --json carries leftoverCopies with count 0: ${json.stdout}`);
    const failOn = runCli(['doctor', '--fail-on', 'warn'], input.env);
    assert.equal(failOn.status, document.findings.some((entry) => entry.severity === 'warn' || entry.severity === 'error') ? 2 : 0);
  });
});

// Round B fix loop: a copies folder or run folder the tool cannot open is said, never counted as 0. Like the tests above,
// these match facts only (a folder's path, a run folder's name, a count as a number), never a sentence.

// The planted folder must truly refuse in this process before a test leans on it (a root user opens a mode 000 folder).
function assertRefuses(folder: string): void {
  assert.throws(() => readdirSync(folder), (error: NodeJS.ErrnoException) => error.code === 'EACCES' || error.code === 'EPERM',
    `${folder} must refuse to be listed for this test; a root user lists it`);
}

// The numbers a line carries once each given path or name is taken out of it, longest first.
function numbersOutside(line: string, parts: string[]): number[] {
  let rest = line;
  for (const part of [...parts].sort((a, b) => b.length - a.length)) rest = rest.split(part).join(' ');
  return (rest.match(/\d+/g) ?? []).map(Number);
}

async function shutCopiesFolder(data: string): Promise<{ folder: string; restore(): Promise<void> }> {
  const folder = path.join(data, COPIES);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o000);
  return { folder, async restore() { await chmod(folder, 0o700); } };
}

test('(F1a) an existing vendor-copies the tool cannot open: a run that writes the store without a copy says one stderr line naming it; stdout and the exit code are unchanged, also under --quiet', posixOnly, async () => {
  for (const args of [['scan', '--vendor', 'claude', '--json'], ['scan', '--vendor', 'claude', '--json', '--quiet']]) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(path.join(root, 'shut'));
      const twin = await quietLayout(path.join(root, 'twin'));
      const shut = await shutCopiesFolder(input.data);
      const label = args.join(' ');
      try {
        assertRefuses(shut.folder);
        const result = runCli(args, input.env);
        const clean = runCli(args, twin.env);
        assert.equal(clean.status, 0, `${label} without the fixture: ${clean.stderr}`);
        assert.equal(result.status, clean.status, `${label}: the exit code is unchanged: ${result.stderr}`);
        assert.equal(result.stdout.includes(COPIES), false, `${label}: nothing about the folder reaches stdout`);
        assert.deepEqual(parsedStdout(args, result.stdout), parsedStdout(args, clean.stdout), `${label}: stdout parses as before`);
        assert.equal(linesNaming(result.stderr, shut.folder).length, 1, `${label}: one stderr line names ${shut.folder}: ${result.stderr}`);
        assert.equal(linesNaming(result.stderr, shut.folder)[0], `Cannot open ${shut.folder} (EACCES); database copies from earlier scans may remain in it`);
      } finally {
        await shut.restore();
      }
    });
  }
});

test('(F1b) doctor with an existing vendor-copies it cannot open: its own state, never a leftover count of 0 for it, and a warn finding', posixOnly, async () => {
  await withTempFolder(async (root) => {
    const input = await quietLayout(root);
    const shut = await shutCopiesFolder(input.data);
    try {
      assertRefuses(shut.folder);
      const text = runCli(['doctor'], input.env);
      assert.equal(text.status, 0, text.stderr);
      const lines = linesNaming(text.stdout, shut.folder).filter((line) => !line.startsWith('Findings:'));
      assert.equal(lines.length, 1, `one doctor line names ${shut.folder}: ${text.stdout}`);
      assert.equal(numbersIn(lines[0] as string, shut.folder).includes(0), false, `the doctor line for ${shut.folder} carries no count of 0: ${lines[0]}`);
      const json = runCli(['doctor', '--json'], input.env);
      assert.equal(json.status, 0, json.stderr);
      const document = JSON.parse(json.stdout) as DoctorJson;
      assert.equal(document.leftoverCopies?.folder, shut.folder);
      assert.equal(typeof document.leftoverCopies?.folderError, 'string', `leftoverCopies.folderError carries the folder's own state: ${json.stdout}`);
      assert.ok((document.leftoverCopies?.folderError as string).length > 0);
      const finding = document.findings.find((entry) => entry.kind === 'copiesFolderUnopened');
      assert.equal(finding?.severity, 'warn', `a copiesFolderUnopened finding at warn: ${json.stdout}`);
      assert.equal((finding as { detail?: string } | undefined)?.detail, 'cannot open the vendor-copies sub-folder of the data folder; database copies may remain in it');
      assert.equal(lines[0], `Leftover copy folders: count unknown; cannot open ${shut.folder} (EACCES)`);
      const failOn = runCli(['doctor', '--fail-on', 'warn'], input.env);
      assert.equal(failOn.status, 2, 'doctor --fail-on warn exits 2 with a copies folder it cannot open');
    } finally {
      await shut.restore();
    }
  });
});

test('(F1c) a run that makes a copy and stops because vendor-copies cannot be opened: stderr names the folder and the exit code is the stop\'s', posixOnly, async () => {
  for (const args of [['scan', '--vendor', 'cursor', '--json'], ['scan', '--vendor', 'cursor', '--json', '--quiet']]) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(root);
      const shut = await shutCopiesFolder(input.data);
      const label = args.join(' ');
      try {
        assertRefuses(shut.folder);
        const result = runCli(args, input.env);
        assert.equal(result.status, 3, `${label}: the exit code is the stop's: ${result.stderr}`);
        assert.ok(linesNaming(result.stderr, shut.folder).length >= 1, `${label}: stderr names ${shut.folder}: ${result.stderr}`);
        assert.equal(result.stderr.split('\n').includes(`aiplanaudit: cannot open the copy folder (EACCES); nothing was saved and database copies from earlier scans may remain. Check access to the copy folder and run the scan again.`), true, `${label}: the stop's line: ${result.stderr}`);
      } finally {
        await shut.restore();
      }
    });
  }
});

// A marked run folder of the run-name pattern that cannot be opened, inside an openable vendor-copies.
async function plantShutRun(data: string): Promise<{ folder: string; name: string; run: string; restore(): Promise<void> }> {
  const folder = path.join(data, COPIES);
  const name = `${finishedPid()}-x-00000000000000f2`;
  const run = await plantMarkedRun(folder, name);
  await chmod(run, 0o000);
  return { folder, name, run, async restore() { await chmod(run, 0o700); } };
}

test('(F2) a run folder the tool cannot open is counted in the one stderr leftover line and named there', posixOnly, async () => {
  for (const args of [['scan', '--vendor', 'claude', '--json'], ['scan', '--vendor', 'claude', '--json', '--quiet']]) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(root);
      const shut = await plantShutRun(input.data);
      const label = args.join(' ');
      try {
        assertRefuses(shut.run);
        const result = runCli(args, input.env);
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        assert.equal(existsSync(shut.run), true, `${label}: the run folder stays`);
        const lines = linesNaming(result.stderr, shut.folder);
        assert.equal(lines.length, 1, `${label}: one stderr line names ${shut.folder}: ${result.stderr}`);
        assert.ok((lines[0] as string).includes(shut.name), `${label}: the line names the run folder ${shut.name}: ${lines[0]}`);
        assert.ok(numbersOutside(lines[0] as string, [shut.run, shut.folder, shut.name]).includes(1), `${label}: the line counts it, 1: ${lines[0]}`);
        assert.equal(lines[0], `Leftover copy folders: 1 in ${shut.folder}; possibly from a scan still running: 0; folders that could not be opened: ${shut.run}`);
      } finally {
        await shut.restore();
      }
    });
  }
});

test('(F2) doctor counts and names a run folder it cannot open, with the warn finding', posixOnly, async () => {
  await withTempFolder(async (root) => {
    const input = await quietLayout(root);
    const shut = await plantShutRun(input.data);
    try {
      assertRefuses(shut.run);
      const text = runCli(['doctor'], input.env);
      assert.equal(text.status, 0, text.stderr);
      const lines = linesNaming(text.stdout, shut.folder).filter((line) => !line.startsWith('Findings:'));
      assert.equal(lines.length, 1, `one doctor line names ${shut.folder}: ${text.stdout}`);
      assert.ok((lines[0] as string).includes(shut.name), `the doctor line names the run folder ${shut.name}: ${lines[0]}`);
      assert.ok(numbersOutside(lines[0] as string, [shut.run, shut.folder, shut.name]).includes(1), `the doctor line counts it, 1: ${lines[0]}`);
      assert.equal(lines[0], `Leftover copy folders: 1; possibly from a scan still running: 0; folder: ${shut.folder}; folders that could not be opened: ${shut.run}`);
      const json = runCli(['doctor', '--json'], input.env);
      assert.equal(json.status, 0, json.stderr);
      const document = JSON.parse(json.stdout) as DoctorJson;
      assert.equal(document.leftoverCopies?.count, 1, `leftoverCopies.count counts it: ${json.stdout}`);
      assert.deepEqual(document.leftoverCopies?.unopenedRuns, [shut.run], `leftoverCopies.unopenedRuns names it: ${json.stdout}`);
      const finding = document.findings.find((entry) => entry.kind === 'leftoverCopies');
      assert.equal(finding?.severity, 'warn', `a leftoverCopies finding at warn: ${json.stdout}`);
      assert.equal(finding.count, 1);
      const failOn = runCli(['doctor', '--fail-on', 'warn'], input.env);
      assert.equal(failOn.status, 2, 'doctor --fail-on warn exits 2 with a run folder it cannot open');
    } finally {
      await shut.restore();
    }
  });
});

interface LeftoverEngine {
  inspectVendorCopies(dataFolder: string): { folder: string; count: number; liveCount: number };
  setVendorCopyNoticeListener(listener: ((notice: { kind: string; count?: number }) => void) | undefined): void;
  sweepVendorCopies(dataFolder: string): Promise<void>;
}

// The run's own pid is in the folder's name, but the folder is not one of this run's own: it is still a leftover.
test('(F4) a leftover run folder carrying this process\'s pid is counted by the doctor inspection', async () => {
  const engine = await import(engineUrl) as LeftoverEngine;
  await withTempFolder(async (root) => {
    const data = path.join(root, 'data');
    await plantMarkedRun(path.join(data, COPIES), `${process.pid}-x-00000000000000f4`);
    assert.equal(engine.inspectVendorCopies(data).count, 1, 'the folder with this pid is counted');
  });
});

test('(F4) a leftover run folder carrying this process\'s pid is counted in the run\'s leftover notice', async () => {
  const engine = await import(engineUrl) as LeftoverEngine;
  await withTempFolder(async (root) => {
    const data = path.join(root, 'data');
    const run = await plantMarkedRun(path.join(data, COPIES), `${process.pid}-x-00000000000000f5`);
    const counts: number[] = [];
    engine.setVendorCopyNoticeListener((notice) => { if (notice.kind === 'leftoverCopies') counts.push(notice.count as number); });
    try { await engine.sweepVendorCopies(data); } finally { engine.setVendorCopyNoticeListener(undefined); }
    assert.equal(existsSync(run), true, 'a live owner\'s folder stays');
    assert.deepEqual(counts, [1], 'the notice counts the folder with this pid');
  });
});

test('(F7) the line for a copy whose own folder cannot be removed names that run folder under vendor-copies', async () => {
  for (const vendor of ['cursor', 'codex']) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(root);
      const preload = path.join(root, 'remove-fault.mjs');
      await writeFile(preload, removalFaultPreload());
      const folder = path.join(input.data, COPIES);
      const result = runCli(['scan', '--vendor', vendor, '--json'], { ...input.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
      const left = readdirSync(folder);
      assert.equal(left.length, 1, `${vendor}: the run's own folder is left behind`);
      const run = path.join(folder, left[0] as string);
      assert.equal(linesNaming(result.stderr, run).length, 1, `${vendor}: one stderr line names ${run}: ${result.stderr}`);
    });
  }
});

test('(S4) a full scan whose Cursor and Codex copy folders both cannot be removed names each run folder on stderr, once each', async () => {
  await withTempFolder(async (root) => {
    const input = await quietLayout(root);
    const preload = path.join(root, 'remove-fault.mjs');
    await writeFile(preload, removalFaultPreload());
    const folder = path.join(input.data, COPIES);
    const result = runCli(['scan', '--json'], { ...input.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
    const left = readdirSync(folder).sort();
    assert.equal(left.length, 2, `both of the run's own folders are left behind: ${left.join(', ')}: ${result.stderr}`);
    for (const name of left) {
      const run = path.join(folder, name);
      assert.equal(linesNaming(result.stderr, run).length, 1, `one stderr line names ${run}: ${result.stderr}`);
    }
  });
});

// Loaded into a CLI child on Windows: the given folder refuses as a folder without the right to list it does there. Listing it,
// or making, opening, reading or removing anything beneath it, fails with EPERM; an lstat of the folder itself still works.
function listingFaultPreload(target: string): string {
  return `
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const target = path.resolve(${JSON.stringify(target)}).toLowerCase();
const at = (value) => typeof value === 'string' ? path.resolve(value).toLowerCase() : undefined;
const below = (value) => at(value)?.startsWith(target + path.sep) === true;
const listing = (value) => at(value) === target || below(value);
const fault = () => Object.assign(new Error('injected EPERM'), { code: 'EPERM' });
const patch = (owner, key, hits, style) => {
  const original = owner[key];
  if (typeof original !== 'function') return;
  owner[key] = function (target, ...rest) {
    if (hits(target)) {
      if (style === 'promise') return Promise.reject(fault());
      const callback = rest.at(-1);
      if (style === 'callback' && typeof callback === 'function') { process.nextTick(() => callback(fault())); return undefined; }
      throw fault();
    }
    return original.call(this, target, ...rest);
  };
};
for (const key of ['readdirSync', 'opendirSync']) patch(fs, key, listing, 'sync');
for (const key of ['readdir', 'opendir']) { patch(fs, key, listing, 'callback'); patch(fsp, key, listing, 'promise'); }
for (const key of ['mkdirSync', 'openSync', 'rmdirSync', 'rmSync', 'unlinkSync', 'lstatSync', 'statSync', 'readFileSync', 'copyFileSync']) patch(fs, key, below, 'sync');
for (const key of ['mkdir', 'open', 'rmdir', 'rm', 'unlink', 'lstat', 'stat', 'readFile', 'copyFile']) { patch(fs, key, below, 'callback'); patch(fsp, key, below, 'promise'); }
patch(fs, 'createReadStream', below, 'sync');
syncBuiltinESMExports();
`;
}

test('(S2) on Windows, a run that makes a copy and stops because an existing vendor-copies cannot be listed stops through the copies-folder-unopened stop', windowsOnly, async () => {
  for (const args of [['scan', '--vendor', 'cursor', '--json'], ['scan', '--vendor', 'cursor', '--json', '--quiet']]) {
    await withTempFolder(async (root) => {
      const input = await quietLayout(root);
      const folder = path.join(input.data, COPIES);
      await mkdir(folder, { recursive: true });
      const preload = path.join(root, 'listing-fault.mjs');
      await writeFile(preload, listingFaultPreload(folder));
      const label = args.join(' ');
      const result = runCli(args, { ...input.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
      assert.equal(result.status, 3, `${label}: the exit code is the stop's: ${result.stderr}`);
      assert.ok(linesNaming(result.stderr, folder).length >= 1, `${label}: stderr names ${folder}: ${result.stderr}`);
      // The copies-folder-unopened stop's line as macOS and Linux say it (F1c), with only the error code free.
      const stop = /^aiplanaudit: cannot open the copy folder \([A-Z]+\); nothing was saved and database copies from earlier scans may remain\. Check access to the copy folder and run the scan again\.$/;
      assert.equal(result.stderr.split(/\r?\n/).some((line) => stop.test(line)), true, `${label}: the stop is the copies-folder-unopened stop: ${result.stderr}`);
    });
  }
});

test('(S3) on Windows, a run folder that cannot be listed is named as not opened on stderr and in doctor, with the warn finding', windowsOnly, async () => {
  await withTempFolder(async (root) => {
    const input = await quietLayout(root);
    const folder = path.join(input.data, COPIES);
    const name = `${finishedPid()}-x-00000000000000f3`;
    const run = await plantMarkedRun(folder, name);
    const preload = path.join(root, 'listing-fault.mjs');
    await writeFile(preload, listingFaultPreload(run));
    const env = { ...input.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` };
    const result = runCli(['scan', '--vendor', 'claude', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(run), true, 'the run folder stays');
    assert.equal(linesNaming(result.stderr, run).length, 1, `one stderr line names ${run} as not opened: ${result.stderr}`);
    const json = runCli(['doctor', '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    const document = JSON.parse(json.stdout) as DoctorJson;
    assert.deepEqual(document.leftoverCopies?.unopenedRuns, [run], `leftoverCopies.unopenedRuns names it: ${json.stdout}`);
    const finding = document.findings.find((entry) => entry.kind === 'leftoverCopies');
    assert.equal(finding?.severity, 'warn', `a leftoverCopies finding at warn: ${json.stdout}`);
    const failOn = runCli(['doctor', '--fail-on', 'warn'], env);
    assert.equal(failOn.status, 2, 'doctor --fail-on warn exits 2 with a run folder it cannot list');
  });
});
