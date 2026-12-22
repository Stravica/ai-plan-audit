import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, createReadStream, createWriteStream, fchmodSync, fstatSync, futimesSync, lstatSync, mkdirSync, opendirSync, openSync, readFileSync, readSync, readdirSync, rmdirSync, statSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

// Vendor databases are copied only into this one sub-folder of the tool's own data folder, never into the OS temp folder.
export const VENDOR_COPIES_FOLDER = 'vendor-copies';
export const COPY_FAILURE_TEST_VARIABLE = 'AIPLANAUDIT_TEST_COPY_FAILURE';
// The copy code writes this marker first in every run folder it makes; the sweep removes only run folders that carry it.
export const VENDOR_COPY_RUN_MARKER = '.aiplanaudit-run';
export const vendorCopyRunMarkerText = (name: string): string => `aiplanaudit vendor copy run ${name}\n`;

// A failure on the data folder's side of a copy. Readers pass it through as it is: its message is one plain line that names no path.
export class DataFolderCopyError extends Error {}

export class CopySpaceError extends DataFolderCopyError {
  constructor() {
    super('not enough free space in the data folder to copy a vendor database; nothing was saved. Free some space and run the scan again.');
    this.name = 'CopySpaceError';
  }
}

export class CopyFolderBlockedError extends DataFolderCopyError {
  constructor() {
    super('cannot make database copies in the data folder. The copy folder is blocked or has changed. Nothing was saved. Check the folder and retry.');
    this.name = 'CopyFolderBlockedError';
  }
}

export class CopyFolderUnwritableError extends DataFolderCopyError {
  constructor(code: string) {
    super(`cannot write database copies in the data folder (${code}); nothing was saved. Check that the data folder can be written and run the scan again.`);
    this.name = 'CopyFolderUnwritableError';
  }
}

// An existing copies sub-folder that cannot be opened or listed: copies from earlier runs may still be in it.
export class CopiesFolderUnopenedError extends DataFolderCopyError {
  constructor(code: string) {
    super(`cannot open the copy folder (${code}); nothing was saved and database copies from earlier scans may remain. Check access to the copy folder and run the scan again.`);
    this.name = 'CopiesFolderUnopenedError';
  }
}

export interface VendorCopyRun {
  folder: string;
  copy(source: string, target: string): Promise<void>;
  // Removes this run's copy files before another attempt.
  clear(): Promise<void>;
  release(): Promise<void>;
}

const RUN_NAME = /^(\d+)-(\d+|x)-([0-9a-f]{16})$/;
// The only names the copy code writes in a run folder besides its marker.
const COPY_NAMES = new Set(['state.vscdb', 'logs_2.sqlite'].flatMap((name) => ['', '-wal', '-shm', '-journal'].map((suffix) => `${name}${suffix}`)));
const MARKER_LIMIT = 256;
// A run without a known start time is live only while its marker is younger than this; its owner refreshes the marker far more often.
export const UNTIMED_RUN_LIMIT_MS = 24 * 60 * 60 * 1000;
const MARKER_REFRESH_MS = 30 * 1000;
const liveRuns = new Map<string, LiveRun>();
// This process's own run folders already said as left behind; the same process's leftover line does not count them again.
const leftBehindRuns = new Set<string>();
const handledSignals = ['SIGINT', 'SIGTERM'] as const;

export function vendorCopiesFolder(dataFolder: string): string {
  return path.join(dataFolder, VENDOR_COPIES_FOLDER);
}

// What the clean-up could not remove, said to whoever listens (the CLI, on stderr); with no listener nothing is said.
export type VendorCopyNotice =
  | { kind: 'copyLeftBehind'; folder: string }
  | { kind: 'leftoverCopies'; folder: string; count: number; liveCount: number; unopenedRuns?: string[] }
  | { kind: 'copiesFolderUnopened'; folder: string; code: string };
let noticeListener: ((notice: VendorCopyNotice) => void) | undefined;

export function setVendorCopyNoticeListener(listener: ((notice: VendorCopyNotice) => void) | undefined): void {
  noticeListener = listener;
}

function notify(notice: VendorCopyNotice): void {
  try { noticeListener?.(notice); } catch { /* a notice must not change the clean-up */ }
}

// Linux only: the start time of a process in clock ticks since boot (field 22 of /proc/<pid>/stat).
// A pid that has been reused by a later process has a different start time.
export function processStartToken(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    const start = fields[19];
    return start && /^\d+$/.test(start) ? start : undefined;
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// A run folder is live while its owner process is running: the pid answers signal 0 (EPERM counts as running) and,
// where the start time is known, the process with that pid is still the one that made the folder. Where it is not known
// (macOS, Windows), the pid alone could be a later process, so the folder is live only while its marker is younger than
// 24 hours: a running owner refreshes it every 30 seconds.
export function vendorCopyRunLive(name: string, markerModifiedMs = Date.now(), now = Date.now()): boolean {
  const match = RUN_NAME.exec(name);
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !processAlive(pid)) return false;
  if (match[2] === 'x') return now - markerModifiedMs < UNTIMED_RUN_LIMIT_MS;
  const current = processStartToken(pid);
  return current === undefined || current === match[2];
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function noSpace(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOSPC' || code === 'EDQUOT';
}

// Every failure on the data folder's side of a copy becomes one plain line that names no path.
function dataFolderError(error: unknown): DataFolderCopyError {
  if (error instanceof DataFolderCopyError) return error;
  if (noSpace(error)) return new CopySpaceError();
  return new CopyFolderUnwritableError(errorCode(error) ?? 'unknown');
}

// An open folder. On Linux, /proc/self/fd/<fd> names the opened folder itself, so every name beneath it resolves under the handle
// and never again through the folder's path. Elsewhere Node has no call relative to a folder handle, so each removal re-checks
// the path with lstat first: a real directory, the same device and inode as first opened. On Windows a folder is opened by lstat
// and must also be listable, so one that cannot be listed fails here as it fails to open on macOS and Linux.
interface FolderHandle {
  folder: string;
  base: string;
  fd: number | undefined;
  bound: boolean;
  dev: bigint;
  ino: bigint;
}

// O_NONBLOCK: a FIFO planted where a folder or marker belongs must never stall a sweep or a statusline tick.
const NO_WAIT = constants.O_NONBLOCK ?? 0;
const DIRECTORY_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0) | NO_WAIT;

// Opens a folder that must be a real directory, never following a link. Undefined if nothing is there;
// CopyFolderBlockedError if a file or link is there.
function openFolder(folder: string): FolderHandle | undefined {
  if (process.platform === 'win32') {
    let details: BigIntStats;
    try { details = lstatSync(folder, { bigint: true }); } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    if (!details.isDirectory()) throw new CopyFolderBlockedError();
    try { opendirSync(folder).closeSync(); } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    return { folder, base: folder, fd: undefined, bound: false, dev: details.dev, ino: details.ino };
  }
  let fd: number;
  try { fd = openSync(folder, DIRECTORY_FLAGS); } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return undefined;
    if (code === 'ENOTDIR' || code === 'ELOOP') throw new CopyFolderBlockedError();
    throw error;
  }
  const details = fstatSync(fd, { bigint: true });
  const handle: FolderHandle = { folder, base: folder, fd, bound: false, dev: details.dev, ino: details.ino };
  if (process.platform === 'linux') {
    const base = `/proc/self/fd/${fd}`;
    try {
      const named = statSync(base, { bigint: true });
      if (named.dev === details.dev && named.ino === details.ino) Object.assign(handle, { base, bound: true });
    } catch { /* no /proc: re-check by path */ }
  }
  return handle;
}

function closeFolder(handle: FolderHandle | undefined): void {
  if (handle?.fd === undefined) return;
  try { closeSync(handle.fd); } catch { /* already closed */ }
  handle.fd = undefined;
}

function beneath(handle: FolderHandle, name: string): string {
  return path.join(handle.base, name);
}

// True while every handle still names the folder it opened: always when bound; otherwise its path is re-checked with lstat.
function unchanged(...handles: FolderHandle[]): boolean {
  return handles.every((handle) => {
    if (handle.bound) return handle.fd !== undefined;
    try {
      const now = lstatSync(handle.folder, { bigint: true });
      return now.isDirectory() && now.dev === handle.dev && now.ino === handle.ino;
    } catch {
      return false;
    }
  });
}

// The modified time of the tool's own marker in an open run folder: a regular file, never a link, holding exactly the text
// written for this run name. Undefined for anything else.
function markerModified(run: FolderHandle, name: string): number | undefined {
  const marker = beneath(run, VENDOR_COPY_RUN_MARKER);
  let fd: number | undefined;
  try {
    if (!unchanged(run)) return undefined;
    if (constants.O_NOFOLLOW === undefined && !lstatSync(marker).isFile()) return undefined;
    fd = openSync(marker, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | NO_WAIT);
    const details = fstatSync(fd);
    if (!details.isFile() || details.size > MARKER_LIMIT) return undefined;
    const buffer = Buffer.alloc(MARKER_LIMIT + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString('utf8') === vendorCopyRunMarkerText(name) ? details.mtimeMs : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Opens a run folder beneath its parent: its exact name pattern and a real directory, never a link. Undefined for anything else;
// 'unopened' for a real directory of that name that cannot be opened.
function openRunFolderOrUnopened(parent: FolderHandle, name: string): FolderHandle | 'unopened' | undefined {
  if (!RUN_NAME.test(name) || !unchanged(parent)) return undefined;
  try { return openFolder(beneath(parent, name)); } catch (error) {
    if (error instanceof CopyFolderBlockedError) return undefined;
    try { return lstatSync(beneath(parent, name)).isDirectory() ? 'unopened' : undefined; } catch { return undefined; }
  }
}

function openRunFolder(parent: FolderHandle, name: string): FolderHandle | undefined {
  const run = openRunFolderOrUnopened(parent, name);
  return run === 'unopened' ? undefined : run;
}

// A run folder the tool made: its exact name pattern, a real directory, and the tool's marker in it.
function toolRunFolder(parent: FolderHandle, name: string): boolean {
  const run = openRunFolder(parent, name);
  try { return run !== undefined && markerModified(run, name) !== undefined; } finally { closeFolder(run); }
}

function sameEntry(parent: FolderHandle, name: string, run: FolderHandle): boolean {
  try {
    const details = lstatSync(beneath(parent, name), { bigint: true });
    return details.isDirectory() && details.dev === run.dev && details.ino === run.ino;
  } catch {
    return false;
  }
}

// Removes an open run folder only while it holds nothing but the tool's own copy files and marker, all regular files;
// anything else in it and the folder is left as it is. Each removal goes beneath the handles, or after a re-check of them.
// True once the folder is removed.
function removeRunFolder(parent: FolderHandle, name: string, run: FolderHandle): boolean {
  if (!unchanged(parent, run)) return false;
  const entries = readdirSync(run.base);
  if (!onlyOwnFiles(run, entries)) return false;
  const ordered = [...entries.filter((entry) => entry !== VENDOR_COPY_RUN_MARKER), ...entries.filter((entry) => entry === VENDOR_COPY_RUN_MARKER)];
  for (const entry of ordered) {
    if (!unchanged(parent, run)) return false;
    unlinkSync(beneath(run, entry));
  }
  if (!unchanged(parent) || !sameEntry(parent, name, run)) return false;
  rmdirSync(beneath(parent, name));
  return true;
}

function onlyOwnFiles(run: FolderHandle, entries: string[]): boolean {
  return entries.every((entry) => (entry === VENDOR_COPY_RUN_MARKER || COPY_NAMES.has(entry)) && lstatSync(beneath(run, entry)).isFile());
}

// True when a sweep would remove this run folder: the tool's marker, no live owner, only the tool's own files, and writable.
function sweepWouldRemove(run: FolderHandle, name: string): boolean {
  try {
    const modified = markerModified(run, name);
    if (modified === undefined || vendorCopyRunLive(name, modified)) return false;
    if (!onlyOwnFiles(run, readdirSync(run.base))) return false;
    accessSync(run.base, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// unopenedRuns (present only when not empty) names the run folders counted that could not be opened.
// folderError (with no counts) is the state of an existing copies sub-folder that could not be opened or listed.
export type VendorCopyLeftovers =
  | { folder: string; count: number; liveCount: number; unopenedRuns?: string[]; folderError?: undefined }
  | { folder: string; folderError: string };

// Counts the run folders under the copies sub-folder that are not this process's own, and how many of them look live.
// Removes nothing. With skipRemovable set, run folders the next sweep would remove are not counted.
function leftoversBeneath(parent: FolderHandle, skipRemovable: boolean): VendorCopyLeftovers {
  const leftovers: { folder: string; count: number; liveCount: number; unopenedRuns?: string[] } = { folder: parent.folder, count: 0, liveCount: 0 };
  let entries: string[];
  if (!unchanged(parent)) return leftovers;
  try {
    entries = readdirSync(parent.base);
  } catch (error) {
    return { folder: parent.folder, folderError: errorCode(error) ?? 'unknown' };
  }
  for (const name of entries) {
    if (!RUN_NAME.test(name) || liveRuns.has(name) || leftBehindRuns.has(name)) continue;
    const run = openRunFolderOrUnopened(parent, name);
    if (run === 'unopened') {
      leftovers.count += 1;
      (leftovers.unopenedRuns ??= []).push(path.join(parent.folder, name));
      continue;
    }
    if (!run) continue;
    try {
      if (skipRemovable && sweepWouldRemove(run, name)) continue;
      leftovers.count += 1;
      const modified = markerModified(run, name);
      if (modified !== undefined && vendorCopyRunLive(name, modified)) leftovers.liveCount += 1;
    } finally {
      closeFolder(run);
    }
  }
  return leftovers;
}

function reportLeftovers(parent: FolderHandle): void {
  if (!noticeListener) return;
  const leftovers = leftoversBeneath(parent, false);
  if (leftovers.folderError !== undefined) notify({ kind: 'copiesFolderUnopened', folder: leftovers.folder, code: leftovers.folderError });
  else if (leftovers.count > 0) notify({ kind: 'leftoverCopies', ...leftovers });
}

// An existing copies sub-folder that cannot be opened: undefined for a missing folder or a file or link in its place.
function unopenedFolderCode(error: unknown): string | undefined {
  if (error instanceof DataFolderCopyError || errorCode(error) === 'ENOENT') return undefined;
  return errorCode(error) ?? 'unknown';
}

// What a sweep would leave in the data folder's copies sub-folder, read without removing anything (for doctor).
export function inspectVendorCopies(dataFolder: string): VendorCopyLeftovers {
  const folder = vendorCopiesFolder(dataFolder);
  let parent: FolderHandle | undefined;
  try { parent = openFolder(folder); } catch (error) {
    const code = unopenedFolderCode(error);
    return code === undefined ? { folder, count: 0, liveCount: 0 } : { folder, folderError: code };
  }
  if (!parent) return { folder, count: 0, liveCount: 0 };
  try { return leftoversBeneath(parent, true); } finally { closeFolder(parent); }
}

function sweepBeneath(parent: FolderHandle): void {
  let entries: string[];
  if (!unchanged(parent)) return;
  try {
    entries = readdirSync(parent.base);
  } catch (error) {
    notify({ kind: 'copiesFolderUnopened', folder: parent.folder, code: errorCode(error) ?? 'unknown' });
    return;
  }
  for (const name of entries) {
    if (liveRuns.has(name)) continue;
    const run = openRunFolder(parent, name);
    if (!run) continue;
    try {
      const modified = markerModified(run, name);
      if (modified !== undefined && !vendorCopyRunLive(name, modified)) removeRunFolder(parent, name, run);
    } catch { /* the next run tries again */ } finally {
      closeFolder(run);
    }
  }
}

// Removes the run folders in the copies sub-folder that the tool made and no live run owns. Nothing else there is opened or removed,
// and a copies sub-folder that is a file or a link is left alone. Best effort: what cannot be removed now is tried again next run,
// and what is still there afterwards is said to the notice listener.
export async function sweepVendorCopies(dataFolder: string): Promise<void> {
  let parent: FolderHandle | undefined;
  try { parent = openFolder(vendorCopiesFolder(dataFolder)); } catch (error) {
    const code = unopenedFolderCode(error);
    if (code !== undefined) notify({ kind: 'copiesFolderUnopened', folder: vendorCopiesFolder(dataFolder), code });
    return;
  }
  if (!parent) return;
  try {
    sweepBeneath(parent);
    reportLeftovers(parent);
  } finally { closeFolder(parent); }
}

interface LiveRun {
  name: string;
  parent: FolderHandle;
  run: FolderHandle | undefined;
  marker: number | undefined;
  refresh: NodeJS.Timeout | undefined;
}

// Sets the marker's modified time to now, through its open descriptor.
function touchMarker(live: LiveRun): void {
  if (live.marker === undefined) return;
  const now = new Date();
  try { futimesSync(live.marker, now, now); } catch { /* the next refresh tries again */ }
}

// Removes this process's own run folder (the same rule: only the tool's own files) and closes its handles.
// A folder that cannot be removed is said to the notice listener at once, so a signal's path says it too.
function removeOwnRun(live: LiveRun): void {
  if (live.refresh) clearInterval(live.refresh);
  if (live.marker !== undefined) {
    try { closeSync(live.marker); } catch { /* already closed */ }
    live.marker = undefined;
  }
  let removed = false;
  try { if (live.run) removed = removeRunFolder(live.parent, live.name, live.run); } catch { /* the next run sweeps it */ } finally {
    if (live.run && !removed) {
      leftBehindRuns.add(live.name);
      notify({ kind: 'copyLeftBehind', folder: path.join(live.parent.folder, live.name) });
    }
    closeFolder(live.run);
    closeFolder(live.parent);
    liveRuns.delete(live.name);
    if (liveRuns.size === 0) removeHandlers();
  }
}

function removeLiveRunsNow(): void {
  for (const live of [...liveRuns.values()]) removeOwnRun(live);
}

const onExit = (): void => removeLiveRunsNow();
const onSignal = (signal: NodeJS.Signals): void => {
  removeLiveRunsNow();
  removeHandlers();
  // With no other listener, raise the signal again so the process ends exactly as it would have without this handler.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
};

function installHandlers(): void {
  for (const signal of handledSignals) process.on(signal, onSignal);
  process.on('exit', onExit);
}

function removeHandlers(): void {
  for (const signal of handledSignals) process.off(signal, onSignal);
  process.off('exit', onExit);
}

// Makes the copies sub-folder if it is absent and opens it. A file or link in its place is never removed or replaced.
// A folder wider than 0700 is tightened (through its handle) only when it holds nothing but the tool's own run folders.
function openCopiesFolder(folder: string): FolderHandle {
  try {
    mkdirSync(folder, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  let parent: FolderHandle | undefined;
  try { parent = openFolder(folder); } catch (error) {
    const code = unopenedFolderCode(error);
    if (code === undefined) throw error;
    notify({ kind: 'copiesFolderUnopened', folder, code });
    throw new CopiesFolderUnopenedError(code);
  }
  if (!parent) throw Object.assign(new Error('the copies sub-folder is gone'), { code: 'ENOENT' });
  try {
    if (parent.fd !== undefined && (fstatSync(parent.fd).mode & 0o777) !== 0o700
      && unchanged(parent) && readdirSync(parent.base).every((name) => toolRunFolder(parent, name))) fchmodSync(parent.fd, 0o700);
    return parent;
  } catch (error) {
    closeFolder(parent);
    throw error;
  }
}

// Sweeps leftovers, then makes this run's own folder (0700, its marker written first) inside the copies sub-folder of the data folder.
// The data folder itself must already exist; this never creates it or its ancestors. The copies sub-folder is opened once,
// and the run folder, its marker and its copies are made beneath that handle.
export async function startVendorCopy(dataFolder: string): Promise<VendorCopyRun> {
  let parent: FolderHandle;
  try { parent = openCopiesFolder(vendorCopiesFolder(dataFolder)); } catch (error) {
    throw dataFolderError(error);
  }
  sweepBeneath(parent);
  reportLeftovers(parent);
  const name = `${process.pid}-${processStartToken(process.pid) ?? 'x'}-${randomBytes(8).toString('hex')}`;
  const live: LiveRun = { name, parent, run: undefined, marker: undefined, refresh: undefined };
  if (liveRuns.size === 0) installHandlers();
  liveRuns.set(name, live);
  let run: FolderHandle;
  try {
    if (!unchanged(parent)) throw new CopyFolderBlockedError();
    mkdirSync(beneath(parent, name), { mode: 0o700 });
    const opened = openFolder(beneath(parent, name));
    if (!opened) throw Object.assign(new Error('the run folder is gone'), { code: 'ENOENT' });
    run = live.run = opened;
    if (run.fd !== undefined) fchmodSync(run.fd, 0o700);
    if (!unchanged(parent, run)) throw new CopyFolderBlockedError();
    live.marker = openSync(beneath(run, VENDOR_COPY_RUN_MARKER), 'wx', 0o600);
    writeSync(live.marker, vendorCopyRunMarkerText(name));
    // Kept open while the run lives, so the marker's modified time can be refreshed as the copy is written.
    live.refresh = setInterval(() => touchMarker(live), MARKER_REFRESH_MS);
    live.refresh.unref();
  } catch (error) {
    removeOwnRun(live);
    throw dataFolderError(error);
  }
  const folder = path.join(vendorCopiesFolder(dataFolder), name);
  const copyName = (target: string): string => {
    const base = path.basename(target);
    if (path.dirname(target) !== folder || !COPY_NAMES.has(base)) throw new Error('a vendor copy goes only in its own run folder');
    return base;
  };
  let released = false;
  return {
    folder,
    async copy(source, target) {
      const base = copyName(target);
      touchMarker(live);
      let fd: number;
      try {
        if (!unchanged(parent, run)) throw new CopyFolderBlockedError();
        // The copy is created 0600 and written by stream, so even a copy cut short by a kill is never wider than 0600.
        fd = openSync(beneath(run, base), 'wx', 0o600);
      } catch (error) {
        throw dataFolderError(error);
      }
      // A failure reading the vendor's file is passed on as it is; a failure writing the copy is the data folder's.
      const reader = createReadStream(source);
      const writer = createWriteStream(beneath(run, base), { fd });
      let failedFirst: 'source' | 'copy' | undefined;
      reader.once('error', () => { failedFirst ??= 'source'; });
      writer.once('error', () => { failedFirst ??= 'copy'; });
      try {
        await pipeline(reader, writer);
      } catch (error) {
        if (failedFirst === 'source') throw error;
        throw dataFolderError(error);
      }
      if (process.env[COPY_FAILURE_TEST_VARIABLE] === 'ENOSPC') throw new CopySpaceError();
    },
    async clear() {
      for (const entry of COPY_NAMES) {
        if (!unchanged(parent, run)) throw new CopyFolderBlockedError();
        try { unlinkSync(beneath(run, entry)); } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw dataFolderError(error);
        }
      }
    },
    async release() {
      if (released) return;
      released = true;
      removeOwnRun(live);
    },
  };
}
