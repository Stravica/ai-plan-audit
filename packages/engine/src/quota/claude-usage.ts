// `quota --fetch`: the user's own Claude Code is started once, asked for `/usage`, and its report is turned into quota
// readings or one named error. This is the only module that starts Claude Code, and `quota --fetch` is the only
// command that asks it to. Nothing Claude Code prints leaves here but the named fields of a limit:
// output is held in memory alone, its standard error is never read, and no error carries a byte of either.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { defaultDataFolder } from '../platform/index.js';
import type { QuotaObservation } from '../store/index.js';
import { ALL_MODELS_SCOPE, makeQuotaObservation } from './index.js';

export const CLAUDE_USAGE_ARGUMENTS = ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode'] as const;
// Set for Claude Code and everything it starts, so that a hook which runs the fetch is refused and cannot loop.
export const CLAUDE_USAGE_MARKER = 'AIPLANAUDIT_FETCH_RUNNING';
export const CLAUDE_PROGRAM_VARIABLE = 'AIPLANAUDIT_CLAUDE';
export const CLAUDE_USAGE_OUTPUT_LIMIT = 8 * 1024 * 1024;
const FORCE_AFTER_MS = 2_000;
const NOT_STATED_SCOPE = 'not stated';

export type ClaudeUsageFailure =
  | { code: 'folderUnusable'; folder: string }
  | { code: 'claudeNotFound' }
  | { code: 'claudeTimedOut'; seconds: number }
  | { code: 'claudeFailed'; exitCode: number | null; signal: NodeJS.Signals | null }
  | { code: 'noUsageReport' | 'noLimits' | 'reportUnreadable' };

export interface ClaudeLimit {
  windowLabel: string;
  windowMinutes: number | null;
  scope: string;
  usedPercent: number;
  resetsAt: string | null;
  severity: string | null;
}

export interface ClaudeUsageReport { limits: ClaudeLimit[] }

export type ClaudeUsageOutcome =
  | ({ kind: 'report'; observedAt: string } & ClaudeUsageReport)
  | { kind: 'failed'; failure: ClaudeUsageFailure }
  | { kind: 'interrupted'; signal: NodeJS.Signals };

// ---- Before a start

export type ClaudeUsageRefusal = 'alreadyRunning' | 'severalConfigFolders' | 'relativeProgram';

export function claudeUsageRefusal(environment: NodeJS.ProcessEnv): ClaudeUsageRefusal | undefined {
  if (environment[CLAUDE_USAGE_MARKER]) return 'alreadyRunning';
  if ((environment.CLAUDE_CONFIG_DIR ?? '').split(path.delimiter).filter(Boolean).length > 1) return 'severalConfigFolders';
  const named = environment[CLAUDE_PROGRAM_VARIABLE];
  return named && !path.isAbsolute(named) ? 'relativeProgram' : undefined;
}

// Always in the default data folder: --store and AIPLANAUDIT_HOME can point inside a project, whose settings and
// CLAUDE.md Claude Code would then read.
export const claudeUsageFolder = (): string => path.join(defaultDataFolder(), 'claude-usage');

async function folderReady(folder: string): Promise<boolean> {
  try {
    await mkdir(path.dirname(folder), { recursive: true });
    await mkdir(folder, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    if (!(await lstat(folder)).isDirectory()) return false;
    await access(folder, constants.R_OK | constants.X_OK);
    return (await readdir(folder)).length === 0;
  } catch { return false; }
}

async function canRun(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch { return false; }
}

// Looked for here and not by the system, which would read a relative entry of the path from the child's folder.
async function findClaude(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const named = environment[CLAUDE_PROGRAM_VARIABLE];
  if (named) return await canRun(named) ? named : undefined;
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const search = environment.PATH;
  if (!search) return undefined;
  for (const entry of search.split(path.delimiter)) {
    const file = path.resolve(process.platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry, name);
    if (await canRun(file)) return file;
  }
  return undefined;
}

// ---- Starting, limiting and ending

type RunResult =
  | { kind: 'notStarted' } | { kind: 'timedOut' } | { kind: 'tooLarge' }
  | { kind: 'interrupted'; signal: NodeJS.Signals }
  | { kind: 'ended'; exitCode: number | null; signal: NodeJS.Signals | null; output: Buffer };

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { process.kill(-pid, signal); return true; } catch { return false; }
}

// Ends Claude Code and everything it started: asked first, by force after two seconds, or at once when hurried.
async function endGroup(child: ChildProcess, hurried: () => boolean): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  if (process.platform === 'win32') {
    // Windows has no process group to signal, and a console program cannot be asked: its tree is ended by force.
    const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    if (!exited()) spawnSync(system, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
  } else {
    signalGroup(pid, 'SIGTERM');
    const deadline = Date.now() + FORCE_AFTER_MS;
    // The group outlives its leader for as long as one member runs, so the leader's own exit does not end the wait.
    while (Date.now() < deadline && !hurried() && signalGroup(pid, 0)) await pause(25);
    signalGroup(pid, 'SIGKILL');
  }
  for (let waited = 0; waited < 1_000 && !exited(); waited += 25) await pause(25);
}

// What a Claude Code session hands to the programs it starts, a messaging socket and its token among it. A person may ask
// their own session to run the fetch, and the Claude Code it starts has no use for these. All else is passed on, since a
// sign-in or a connection may stand on any other variable.
const sessionVariables = new Set(['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH']);
const sessionVariablePrefixes = ['CLAUDE_CODE_SESSION_', 'CLAUDE_CODE_CHILD_', 'CLAUDE_CODE_BRIDGE_', 'CLAUDE_CODE_MESSAGING_'];

const withoutSessionVariables = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(environment)
  .filter(([name]) => !sessionVariables.has(name) && !sessionVariablePrefixes.some((prefix) => name.startsWith(prefix))));

const interruptSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

async function runClaude(program: string, folder: string, timeoutMs: number, environment: NodeJS.ProcessEnv): Promise<RunResult> {
  let child: ChildProcess;
  try {
    child = spawn(program, [...CLAUDE_USAGE_ARGUMENTS], {
      cwd: folder, env: { ...withoutSessionVariables(environment), [CLAUDE_USAGE_MARKER]: '1' }, shell: false, windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      // A process group of its own, so that all of it can be ended. The terminal's Ctrl-C then reaches this tool alone.
      detached: process.platform !== 'win32',
    });
  } catch { return { kind: 'notStarted' }; }
  const output = child.stdout;
  let chunks: Buffer[] = [];
  let bytes = 0;
  let outputEnded = false;
  const interrupts: NodeJS.Signals[] = [];
  let timer: NodeJS.Timeout | undefined;
  const listeners = new Map<NodeJS.Signals, () => void>();
  try {
    type First = { kind: 'notStarted' } | { kind: 'timedOut' } | { kind: 'tooLarge' } | { kind: 'interrupted'; signal: NodeJS.Signals }
      | { kind: 'exited'; exitCode: number | null; signal: NodeJS.Signals | null };
    // Whatever comes first settles it; what comes later changes nothing.
    const first = await new Promise<First>((resolve) => {
      for (const signal of interruptSignals) {
        const listener = (): void => { interrupts.push(signal); resolve({ kind: 'interrupted', signal }); };
        listeners.set(signal, listener);
        process.on(signal, listener);
      }
      timer = setTimeout(() => resolve({ kind: 'timedOut' }), timeoutMs);
      child.on('error', () => { if (child.pid === undefined) resolve({ kind: 'notStarted' }); });
      child.once('exit', (exitCode, signal) => resolve({ kind: 'exited', exitCode, signal }));
      output?.on('error', () => { outputEnded = true; });
      output?.once('end', () => { outputEnded = true; });
      output?.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > CLAUDE_USAGE_OUTPUT_LIMIT) { chunks = []; resolve({ kind: 'tooLarge' }); } else chunks.push(chunk);
      });
    });
    clearTimeout(timer);
    if (first.kind === 'notStarted') return first;
    if (first.kind !== 'exited') {
      const before = interrupts.length;
      await endGroup(child, () => interrupts.length > before);
      return first;
    }
    // Claude Code has exited, but a child of its may hold the pipe open for as long as it likes. All that Claude Code
    // wrote is in the pipe by now, so it is read until a few turns of the event loop bring nothing more.
    const drainFrom = Date.now();
    for (let quiet = 0; !outputEnded && bytes <= CLAUDE_USAGE_OUTPUT_LIMIT && (quiet < 3 || Date.now() - drainFrom < 50);) {
      const held = bytes;
      await turn();
      quiet = bytes === held ? quiet + 1 : 0;
    }
    if (interrupts[0]) return { kind: 'interrupted', signal: interrupts[0] };
    if (bytes > CLAUDE_USAGE_OUTPUT_LIMIT) return { kind: 'tooLarge' };
    return { kind: 'ended', exitCode: first.exitCode, signal: first.signal, output: Buffer.concat(chunks) };
  } finally {
    clearTimeout(timer);
    // Let go of the pipe and the process, or a child that is left alone would keep this tool alive.
    output?.destroy();
    child.unref();
    for (const [signal, listener] of listeners) process.off(signal, listener);
  }
}

// ---- Reading the events

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;

// The first event whose own usage_report is an object; what that report lacks is not mended by a later one.
function readReport(output: string): Fields | undefined {
  for (const line of output.split('\n')) {
    let event: Fields | undefined;
    try { event = fieldsOf(JSON.parse(line)); } catch { continue; }
    const report = fieldsOf(event?.usage_report);
    if (report) return report;
  }
  return undefined;
}

// A date and a time with a zone, as an ISO time in UTC; undefined for anything else.
function zonedTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:([Zz])|([+-]\d{2}):?(\d{2}))$/.exec(value);
  if (!parts) return undefined;
  const [, year, month, day, clock, utc, hours, minutes] = parts;
  // Date.parse takes a 30 February as a day in March.
  if (Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) return undefined;
  const time = Date.parse(`${year}-${month}-${day}T${clock}${utc ? 'Z' : `${hours}:${minutes}`}`);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

// ---- Turning limits into readings

// Control characters, the line and paragraph separators, and the marks that set or turn text direction.
// eslint-disable-next-line no-control-regex
const unprintable = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const plainText = (value: unknown): value is string => {
  if (typeof value !== 'string' || unprintable.test(value)) return false;
  const length = [...value].length;
  return length >= 1 && length <= 64;
};
const absent = (value: unknown): value is null | undefined => value === null || value === undefined;

const knownKinds = new Map<string, { windowLabel: string; windowMinutes: number; base: string | undefined }>([
  ['session', { windowLabel: '5h', windowMinutes: 300, base: ALL_MODELS_SCOPE }],
  ['weekly_all', { windowLabel: '7d', windowMinutes: 10_080, base: ALL_MODELS_SCOPE }],
  ['weekly_scoped', { windowLabel: '7d', windowMinutes: 10_080, base: undefined }],
]);
// Labels and scopes this tool gives a meaning of its own, so a report may not bring them.
const reservedKinds = new Set(['spend', '5h', '7d']);
const reservedScopes = new Set([ALL_MODELS_SCOPE, NOT_STATED_SCOPE]);

// The scope text of a limit; undefined when it cannot be read. `base` stands where no model is named.
export function claudeScopeText(value: unknown, base: string | undefined): string | undefined {
  const scope = absent(value) ? {} : fieldsOf(value);
  if (!scope) return undefined;
  let text = base;
  if (!absent(scope.model)) {
    const name = fieldsOf(scope.model)?.display_name;
    if (!plainText(name) || reservedScopes.has(name)) return undefined;
    text = name;
  }
  if (text === undefined) return undefined;
  if (!absent(scope.surface)) {
    if (!plainText(scope.surface)) return undefined;
    text += ` / ${scope.surface}`;
  }
  // A key not known here narrows the limit in a way this version cannot name, so it is never shown as the plain limit.
  return Object.entries(scope).some(([key, held]) => key !== 'model' && key !== 'surface' && !absent(held)) ? `${text} / other` : text;
}

export function readClaudeLimit(value: unknown): ClaudeLimit | undefined {
  const limit = fieldsOf(value);
  if (!limit) return undefined;
  const { kind, percent, resets_at: reset, severity } = limit;
  if (!plainText(kind) || reservedKinds.has(kind)) return undefined;
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return undefined;
  if (!absent(severity) && !plainText(severity)) return undefined;
  const resetsAt = absent(reset) ? null : zonedTime(reset);
  if (resetsAt === undefined) return undefined;
  const known = knownKinds.get(kind);
  const scope = claudeScopeText(limit.scope, known ? known.base : NOT_STATED_SCOPE);
  if (scope === undefined) return undefined;
  return { windowLabel: known?.windowLabel ?? kind, windowMinutes: known?.windowMinutes ?? null, scope, usedPercent: percent,
    resetsAt, severity: severity ?? null };
}

// The whole of what is kept from the output, or why nothing is.
export function readClaudeUsageOutput(output: string): ClaudeUsageReport | 'noUsageReport' | 'noLimits' | 'reportUnreadable' {
  const report = readReport(output);
  if (!report) return 'noUsageReport';
  const listed = fieldsOf(report.rate_limits)?.limits;
  if (!Array.isArray(listed) || listed.length === 0) return 'noLimits';
  const limits: ClaudeLimit[] = [];
  const seen = new Set<string>();
  for (const item of listed) {
    const limit = readClaudeLimit(item);
    const identity = limit && JSON.stringify([limit.windowMinutes, limit.windowLabel, limit.scope]);
    if (!limit || !identity || seen.has(identity)) return 'reportUnreadable';
    seen.add(identity);
    limits.push(limit);
  }
  return { limits };
}

export const claudeUsageObservations = (limits: ClaudeLimit[], machineId: string, observedAt: string): QuotaObservation[] =>
  limits.map((limit) => makeQuotaObservation({ vendor: 'claude', machineId, accountId: null, ...limit, observedAt, source: 'claudeUsage' }));

// ---- The fetch: the first outcome that fits, in this order

export async function fetchClaudeUsage(timeoutSeconds: number, environment: NodeJS.ProcessEnv = process.env): Promise<ClaudeUsageOutcome> {
  const failed = (failure: ClaudeUsageFailure): ClaudeUsageOutcome => ({ kind: 'failed', failure });
  const folder = claudeUsageFolder();
  if (!await folderReady(folder)) return failed({ code: 'folderUnusable', folder });
  const program = await findClaude(environment);
  if (!program) return failed({ code: 'claudeNotFound' });
  const run = await runClaude(program, folder, timeoutSeconds * 1_000, environment);
  if (run.kind === 'interrupted') return run;
  if (run.kind === 'notStarted') return failed({ code: 'claudeNotFound' });
  if (run.kind === 'timedOut') return failed({ code: 'claudeTimedOut', seconds: timeoutSeconds });
  if (run.kind === 'tooLarge') return failed({ code: 'reportUnreadable' });
  const observedAt = new Date().toISOString();
  if (run.exitCode !== 0) return failed({ code: 'claudeFailed', exitCode: run.exitCode, signal: run.signal });
  const report = readClaudeUsageOutput(run.output.toString('utf8'));
  return typeof report === 'string' ? failed({ code: report }) : { kind: 'report', observedAt, ...report };
}
