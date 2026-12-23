// A scratch home for the tests of the numbered issues: every run of the CLI has it alone, with DO_NOT_TRACK=1, and reaches
// nothing outside this machine (spawn-env.mjs).
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { openStore, type Store, type StoreRecord } from '../../engine/src/store/index.js';
import { openMachineStore } from '../../engine/src/readers/codex/fixtures/growth.js';
import { spawnEnv } from './spawn-env.js';

export const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

export interface Ran { status: number | null; stdout: string; stderr: string }
export interface Home {
  root: string; store: string; claude: string; codex: string;
  run(args: string[], environment?: NodeJS.ProcessEnv, input?: string): Ran;
  // The JSON document a run prints; a run that prints none gives an empty one with its exit code and error text.
  json<T>(args: string[], environment?: NodeJS.ProcessEnv): T;
  // Opens the store, creating it with a machine id that every home shares, and closes it again.
  withStore<T>(work: (store: Store) => T | Promise<T>): Promise<T>;
}

export const MACHINE = 'machine-synthetic';

// The environment of one home, before the guard and the loopback server are added to it (spawnEnv).
export function environmentOf(root: string, changes: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const at = (name: string): string => path.join(root, name);
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', HOME: root, USERPROFILE: root, APPDATA: at('appdata'), LOCALAPPDATA: at('local'), XDG_CONFIG_HOME: at('config'), XDG_DATA_HOME: at('data'),
    XDG_STATE_HOME: at('state'), XDG_CACHE_HOME: at('cache'), CLAUDE_CONFIG_DIR: at('claude'), CODEX_HOME: at('codex'), CURSOR_CONFIG_DIR: at('cursor'), AIPLANAUDIT_HOME: at('store'),
    AIPLANAUDIT_CLAUDE: at('no-claude'), DO_NOT_TRACK: '1' };
  for (const name of ['AIPLANAUDIT_TELEMETRY', 'AIPLANAUDIT_UPDATE_CHECK', 'AIPLANAUDIT_FORCE_WASM']) delete env[name];
  Object.assign(env, changes);
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  return env;
}

export function homeAt(root: string): Home {
  const store = path.join(root, 'store'); const claude = path.join(root, 'claude'); const codex = path.join(root, 'codex');
  const run = (args: string[], environment: NodeJS.ProcessEnv = {}, input?: string): Ran => {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(environmentOf(root, environment)), input: input ?? '', maxBuffer: 64 * 1024 * 1024 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  let made = false;
  return { root, store, claude, codex, run,
    json<T>(args: string[], environment: NodeJS.ProcessEnv = {}): T {
      const result = run(args, environment);
      try { return JSON.parse(result.stdout) as T; } catch { return { status: result.status, stderr: result.stderr } as T; }
    },
    async withStore<T>(work: (store: Store) => T | Promise<T>): Promise<T> {
      const open = made ? await openStore({ storeOverride: store }) : await openMachineStore(store, MACHINE);
      made = true;
      try { return await work(open); } finally { await open.close(); }
    } };
}

export const withHome = (work: (home: Home) => Promise<void>): Promise<void> => withTempFolder((root) => work(homeAt(root)));

type Row = Record<string, unknown>;
// Every row of a store in every field, read through the store's own functions.
export interface Rows { records: Row[]; rawEvents: Row[]; readings: Row[]; billed: Row[]; corrections: Row[]; receipts: Row[] }

export function rowsOf(store: Store): Rows {
  const plain = (values: readonly object[]): Row[] => values.map((value) => ({ ...value }));
  const receipts = store.database.all<{ id: string }>('SELECT id FROM receipts ORDER BY id').map(({ id }) => ({ ...store.receipt(id) }));
  return { records: plain(store.records()), rawEvents: plain(store.rawEvents()), readings: plain(store.quotaObservations()), billed: plain(store.cursorBilledUsage()),
    corrections: plain(store.corrections()), receipts };
}

export const recordsById = (rows: StoreRecord[]): Record<string, StoreRecord> => Object.fromEntries(rows.map((row) => [row.id, row]));

// A child in which no native file loads, as on a platform without a prebuilt one.
export async function withoutNative(home: Home): Promise<NodeJS.ProcessEnv> {
  const file = path.join(home.root, 'no-native.mjs');
  await writeFile(file, "process.dlopen = () => { throw new Error('made-up: no native file loads here'); };\n");
  return { NODE_OPTIONS: `--import ${pathToFileURL(file).href}` };
}
