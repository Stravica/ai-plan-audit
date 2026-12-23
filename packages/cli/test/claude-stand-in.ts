// A stand-in for Claude Code and the scratch home it lives in, for the tests of `quota --fetch`.
// No test starts the real Claude Code: every run of the tool gets a path made here, which holds the stand-in's folder
// and nothing else, and an environment built from a list of names, never from the whole of process.env.
// The stand-in is a Node program named `claude`. What it does is a plan the test writes to a file beside it, and what
// it saw goes to a record file whose path is written into the program, so that a tool which passes no environment on
// does not look like one that never started it.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDatabase } from '../../engine/src/store/database.js';
import { openStore, type QuotaObservation, type Store } from '../../engine/src/store/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { spawnEnv } from './spawn-env.js';

export const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
export const claudeTranscripts = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home');
const sampleFile = path.resolve('packages', 'engine', 'src', 'quota', 'fixtures', 'claude-usage', 'sample-2.1.355.json');

// A script named `claude` cannot be started on Windows without a shell, so only a real program could stand in there.
export const needsStandIn = process.platform === 'win32' ? { skip: 'the stand-in is a script, which Windows cannot start without a shell' } : {};

export type Json = Record<string, unknown>;

export interface Plan {
  // Printed on standard output as it stands.
  stdout?: string;
  stderr?: string;
  // Bytes of filler printed after stdout; the stand-in lives on when the pipe is closed on it.
  flood?: number;
  exitCode?: number;
  // Ends itself with this signal after printing.
  signal?: NodeJS.Signals;
  // Milliseconds to wait after printing, or for ever.
  wait?: number | 'forever';
  // Waits before printing until this file is there.
  waitForFile?: string;
  // Records a polite signal and stays.
  ignoreSignals?: boolean;
  // Starts a child that lives for a minute and stays in the stand-in's process group.
  child?: { holdOutput: boolean; ignoreSignals?: boolean };
  // Runs the tool itself with these arguments and the environment it was given, before printing.
  runTool?: string[];
}

export interface StartEvent { event: 'start'; pid: number; parent: number; args: string[]; program: string; folder: string; entries: string[]; env: Record<string, string> }
export interface StandInEvent extends Json { event: string }

const program = (interpreter: string, planFile: string, recordFile: string): string => `#!${interpreter}
'use strict';
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, 'utf8'));
const note = (event) => fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(event) + '\\n');
const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const print = (stream, text) => new Promise((resolve) => stream.write(text, () => resolve()));
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined);
note({ event: 'start', pid: process.pid, parent: process.ppid, args: process.argv.slice(2), program: process.argv[1],
  folder: process.cwd(), entries: fs.readdirSync('.'), env: process.env });
if (plan.ignoreSignals) for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => note({ event: 'signal', name, at: Date.now() }));
const readInput = () => new Promise((resolve) => {
  let bytes = 0;
  const finish = (ended) => { process.stdin.destroy(); resolve({ event: 'input', bytes, ended }); };
  const timer = setTimeout(() => finish(false), 1500);
  process.stdin.on('data', (chunk) => { bytes += chunk.length; });
  process.stdin.on('error', () => { clearTimeout(timer); finish(true); });
  process.stdin.on('end', () => { clearTimeout(timer); finish(true); });
});
(async () => {
  note(await readInput());
  if (plan.child) {
    const code = (plan.child.ignoreSignals ? "for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => undefined);" : '')
      + "process.stdin.destroy(); setTimeout(() => undefined, 60000); process.stderr.write('up');";
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', plan.child.holdOutput ? 'inherit' : 'ignore', 'pipe'],
      env: { PATH: '' } });
    await new Promise((resolve) => child.stderr.once('data', resolve));
    note({ event: 'child', pid: child.pid });
    child.stderr.destroy();
    child.unref();
  }
  if (plan.runTool) {
    const result = spawnSync(process.execPath, [${JSON.stringify(bin)}, ...plan.runTool], { encoding: 'utf8', env: process.env });
    note({ event: 'tool', status: result.status, stdout: result.stdout, stderr: result.stderr });
  }
  while (plan.waitForFile && !fs.existsSync(plan.waitForFile)) await pause(20);
  if (plan.stderr) await print(process.stderr, plan.stderr);
  if (plan.stdout) await print(process.stdout, plan.stdout);
  for (let left = plan.flood || 0; left > 0; left -= 1048576) await print(process.stdout, 'x'.repeat(Math.min(left, 1048576) - 1) + '\\n');
  note({ event: 'printed', at: Date.now() });
  if (plan.wait === 'forever') { setInterval(() => undefined, 1000); return; }
  if (plan.wait) await pause(plan.wait);
  if (plan.signal) { process.kill(process.pid, plan.signal); await pause(5000); }
  process.exit(plan.exitCode || 0);
})();
`;

export interface StandIn {
  // The program, and the folder that holds it and nothing else: the whole of a run's path.
  file: string;
  folder: string;
  plan(next: Plan): Promise<void>;
  events(): Promise<StandInEvent[]>;
  starts(): Promise<StartEvent[]>;
  // Ends what the stand-in left running, by the pids it recorded and only those.
  endLeftovers(): Promise<void>;
}

export const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};

export const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function until(check: () => boolean | Promise<boolean>, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await pause(20);
  }
  return check();
}

export async function makeStandIn(root: string, name = 'stand-in', programName = 'claude'): Promise<StandIn> {
  const folder = path.join(root, name);
  const notes = path.join(root, `${name}-notes`);
  await mkdir(folder, { recursive: true });
  await mkdir(notes, { recursive: true });
  const planFile = path.join(notes, 'plan.json');
  const recordFile = path.join(notes, 'record.jsonl');
  const file = path.join(folder, programName);
  await writeFile(recordFile, '');
  await writeFile(planFile, '{}');
  await writeFile(file, program(process.execPath, planFile, recordFile));
  await chmod(file, 0o755);
  const events = async (): Promise<StandInEvent[]> => (await readFile(recordFile, 'utf8')).split('\n').slice(0, -1)
    .map((line) => JSON.parse(line) as StandInEvent);
  return {
    file, folder, events,
    plan: (next) => writeFile(planFile, JSON.stringify(next)),
    starts: async () => (await events()).filter((item) => item.event === 'start') as unknown as StartEvent[],
    endLeftovers: async () => {
      for (const item of await events()) {
        if ((item.event === 'start' || item.event === 'child') && typeof item.pid === 'number' && alive(item.pid)) {
          try { process.kill(item.pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }
    },
  };
}

export interface ToolResult { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; startedAt: number; closedAt: number; pid: number }

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  // Ends the tool's standard input after these bytes; without it the input holds bytes and stays open.
  input?: string;
  onStart?: (child: ChildProcess, output: () => { stdout: string; stderr: string }) => void | Promise<void>;
}

export interface Home {
  root: string;
  standIn: StandIn;
  // The store the tool uses unless a test leaves AIPLANAUDIT_HOME out.
  store: string;
  config: string;
  env: NodeJS.ProcessEnv;
  run(args: string[], options?: RunOptions): Promise<ToolResult>;
  json<T = QuotaJson>(args: string[], options?: RunOptions): Promise<T>;
  // The tool's default data folder in this home, as `sources` names it.
  defaultFolder(): Promise<string>;
  open<T>(work: (store: Store) => T | Promise<T>): Promise<T>;
  // Every row of every table of the store, as text.
  tables(): Promise<Record<string, string[]>>;
}

const passedOn = ['TZ', 'NODE_OPTIONS', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'SystemDrive'];

function start(args: string[], env: NodeJS.ProcessEnv, options: RunOptions): Promise<ToolResult> {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.stdin.on('error', () => undefined);
  if (options.input === undefined) child.stdin.write('bytes on the standard input of the tool\n'); else child.stdin.end(options.input);
  return new Promise((resolve, reject) => {
    const guard = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`the tool did not end in 60 s: ${args.join(' ')}`)); }, 60_000);
    child.once('error', reject);
    child.once('exit', () => child.stdin.destroy());
    child.once('close', (status, signal) => {
      clearTimeout(guard);
      resolve({ status, signal, stdout, stderr, startedAt, closedAt: Date.now(), pid: child.pid ?? 0 });
    });
    if (options.onStart) Promise.resolve(options.onStart(child, () => ({ stdout, stderr }))).catch((error: unknown) => {
      child.kill('SIGKILL');
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

export async function tablesOf(folder: string): Promise<Record<string, string[]>> {
  const database = await openDatabase({ file: path.join(folder, 'store.db'), readonly: true });
  try {
    const names = database.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => row.name);
    return Object.fromEntries(names.map((name) => [name, database.all(`SELECT * FROM "${name}"`).map((row) => JSON.stringify(row)).sort()]));
  } finally { await database.close(); }
}

// One scratch home: every folder the tool may look in is inside it, and its path holds the stand-in alone.
// `name` is the home folder's own name.
export async function withHome(body: (home: Home) => Promise<void>, options: { name?: string; transcripts?: boolean } = {}): Promise<void> {
  await withTempFolder(async (made) => {
    const root = path.join(await realpath(made), options.name ?? 'home');
    const config = path.join(root, 'claude');
    const store = path.join(root, 'audit');
    for (const folder of [root, config, path.join(root, 'codex'), path.join(root, 'cursor'), path.join(root, 'temp')]) await mkdir(folder, { recursive: true });
    if (options.transcripts) await cp(claudeTranscripts, config, { recursive: true });
    const standIn = await makeStandIn(root);
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(passedOn.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])),
      PATH: standIn.folder, HOME: root, USERPROFILE: root, TMPDIR: path.join(root, 'temp'), TEMP: path.join(root, 'temp'), TMP: path.join(root, 'temp'),
      APPDATA: path.join(root, 'appdata'), LOCALAPPDATA: path.join(root, 'local-appdata'),
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_DATA_HOME: path.join(root, 'xdg-data'), XDG_STATE_HOME: path.join(root, 'xdg-state'),
      XDG_CACHE_HOME: path.join(root, 'xdg-cache'), CLAUDE_CONFIG_DIR: config, CODEX_HOME: path.join(root, 'codex'),
      CURSOR_CONFIG_DIR: path.join(root, 'cursor'), AIPLANAUDIT_HOME: store, DO_NOT_TRACK: '1',
    };
    const run = (args: string[], runOptions: RunOptions = {}): Promise<ToolResult> => {
      const chosen = { ...env, ...runOptions.env };
      for (const [key, value] of Object.entries(chosen)) if (value === undefined) Reflect.deleteProperty(chosen, key);
      return start(args, spawnEnv(chosen), runOptions);
    };
    const home: Home = {
      root, standIn, store, config, env, run,
      json: async <T>(args: string[], runOptions: RunOptions = {}) => {
        const result = await run(args, runOptions);
        assert.equal(result.status, 0, `${args.join(' ')} did not end with 0: ${result.stderr}`);
        return JSON.parse(result.stdout) as T;
      },
      defaultFolder: async () => {
        const result = await run(['sources', '--json'], { env: { AIPLANAUDIT_HOME: undefined } });
        return path.dirname((JSON.parse(result.stdout) as { store: { path: string } }).store.path);
      },
      open: async (work) => {
        const opened = await openStore({ storeOverride: store });
        try { return await work(opened); } finally { await opened.close(); }
      },
      tables: () => tablesOf(store),
    };
    try { await body(home); } finally { await standIn.endLeftovers(); }
  });
}

// What `quota --json` prints, with the fields this release adds.
export interface QuotaJsonRow {
  kind: 'observation' | 'gap'; vendor: string; machineId: string | null; accountId: string | null; windowLabel: string | null; windowMinutes: number | null;
  usedPercent: number; resetsAt: string | null; observedAt: string; scope: string; source: string; severity: string | null; resetSinceObserved: boolean;
}
export interface GateReason { code: string; windowLabel?: string; scope?: string; usedPercent?: number; severity?: string | null }
export interface QuotaJson {
  schema: string; generatedAt: string; receiptId: string | null; rows: QuotaJsonRow[];
  fetch?: { source: string; observedAt: string; readings: number };
  freshness?: { vendor: string; newestObservedAt: string | null; maxAgeSeconds: number; fresh: boolean };
  gate?: { passed: boolean; reasons: GateReason[] };
}

interface Sample { events: Json[] }
const recorded = JSON.parse(await readFile(sampleFile, 'utf8')) as Sample;

export const sampleEvents = (): Json[] => structuredClone(recorded.events);
export const lines = (events: unknown[]): string => events.map((event) => `${JSON.stringify(event)}\n`).join('');
export const reportOf = (events: Json[]): { session: Json; rate_limits: { limits: unknown; extra_usage: Json } } =>
  events.find((event) => 'usage_report' in event)?.usage_report as ReturnType<typeof reportOf>;

// The recorded sample's events with other limits in its report.
export function eventsWith(limits: unknown): Json[] {
  const events = sampleEvents();
  reportOf(events).rate_limits.limits = limits;
  return events;
}

export const farReset = '2100-01-08T00:00:00+00:00';
export const limit = (kind: string, changes: Json = {}): Json => ({ kind, group: kind === 'session' ? 'session' : 'weekly', percent: 12, resets_at: farReset,
  scope: null, severity: 'normal', is_active: false, ...changes });
export const modelScope = (name: unknown, changes: Json = {}): Json => ({ model: { display_name: name }, surface: null, ...changes });

export const observed = (document: { rows: QuotaJsonRow[] }): QuotaJsonRow[] => document.rows.filter((row) => row.kind === 'observation');

// The store's own type does not name the new source or the new column yet; a reading is given in full and cast here.
export interface SeedReading { vendor?: 'claude' | 'codex'; accountId?: string | null; windowLabel?: string; windowMinutes?: number | null; usedPercent: number;
  resetsAt?: string | null; observedAt: string; scope?: string; source?: string; severity?: string | null }

export function seedReading(store: Store, make: (input: Omit<QuotaObservation, 'quotaObservationId'>) => QuotaObservation, reading: SeedReading): QuotaObservation {
  const input = { vendor: 'claude', machineId: store.machineId, accountId: null, windowLabel: '7d', windowMinutes: 10_080, resetsAt: '2100-01-08T00:00:00.000Z',
    scope: 'all-models', source: 'statusline', severity: null, ...reading };
  const row = make(input as unknown as Omit<QuotaObservation, 'quotaObservationId'>);
  store.insertQuotaObservation(row);
  // A table that does not know the source drops the row and says nothing.
  const held = store.quotaObservations().some((item) => item.quotaObservationId === row.quotaObservationId);
  assert.equal(held, true, `the store did not keep a reading of source ${input.source}`);
  return row;
}
