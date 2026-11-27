import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { installRecordPath, readInstallRecord, type StatuslineInstallRecord } from './index.js';
import { acquireStoreLock } from '../store/lock.js';
import { resolveOwnFolders } from '../platform/index.js';

export type SettingsFindingKind = 'consentRequired' | 'configFolderMissing' | 'invalidJson' | 'invalidTopLevel' | 'invalidStatusLine'
  | 'settingsSymlink' | 'configFolderSymlink' | 'multipleConfigDirs' | 'commandNotFound' | 'nativeWindows'
  | 'hookChanged' | 'missingInstallRecord' | 'installRecordPathConflict' | 'settingsHardlink' | 'settingsOwnership'
  | 'settingsUnreadable' | 'settingsUnwritable' | 'settingsChanged' | 'settingsAttributes';

export class SettingsError extends Error {
  constructor(readonly kind: SettingsFindingKind, message: string, readonly exitCode: 1 | 2 | 3 = 2) { super(message); }
}

export interface SettingsTargetInput {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
}

export function resolveSettingsTarget(input: SettingsTargetInput): string {
  const delimiter = input.platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
  const entries = (input.env.CLAUDE_CONFIG_DIR ?? '').split(delimiter).map((entry) => entry.trim()).filter(Boolean);
  if (entries.length > 1) throw new SettingsError('multipleConfigDirs', 'CLAUDE_CONFIG_DIR contains more than one entry');
  return path.join(entries[0] ?? path.join(input.home, '.claude'), 'settings.json');
}

interface MemberSpan { key: string; start: number; valueStart: number; valueEnd: number; end: number }

function scanString(text: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) escaped = false;
    else if (character === '\\') escaped = true;
    else if (character === '"') return index + 1;
  }
  throw new SettingsError('invalidJson', 'settings.json has an unterminated string');
}

const whitespace = (character: string | undefined): boolean => character !== undefined && /\s/.test(character);

function scanValue(text: string, start: number): number {
  if (text[start] === '"') return scanString(text, start);
  if (text[start] === '{' || text[start] === '[') {
    const open = text[start]; const close = open === '{' ? '}' : ']'; let depth = 0;
    for (let index = start; index < text.length; index += 1) {
      if (text[index] === '"') { index = scanString(text, index) - 1; continue; }
      if (text[index] === open) depth += 1;
      if (text[index] === close && --depth === 0) return index + 1;
    }
    throw new SettingsError('invalidJson', 'settings.json has an unterminated value');
  }
  let index = start;
  while (index < text.length && ![',', '}', ']'].includes(text[index] ?? '')) index += 1;
  while (index > start && whitespace(text[index - 1])) index -= 1;
  return index;
}

function objectMembers(text: string, objectStart = 0, objectEnd = text.length): MemberSpan[] {
  let index = objectStart;
  while (whitespace(text[index])) index += 1;
  if (text[index] !== '{') throw new SettingsError('invalidTopLevel', 'settings.json top level is not an object');
  index += 1;
  const rows: MemberSpan[] = [];
  while (index < objectEnd) {
    while (whitespace(text[index])) index += 1;
    if (text[index] === '}') return rows;
    const start = index;
    if (text[index] !== '"') throw new SettingsError('invalidJson', 'settings.json member name is not a string');
    const keyEnd = scanString(text, index);
    const key = JSON.parse(text.slice(index, keyEnd)) as string;
    index = keyEnd;
    while (whitespace(text[index])) index += 1;
    if (text[index] !== ':') throw new SettingsError('invalidJson', 'settings.json member has no colon');
    index += 1;
    while (whitespace(text[index])) index += 1;
    const valueStart = index;
    const valueEnd = scanValue(text, valueStart);
    index = valueEnd;
    while (whitespace(text[index])) index += 1;
    rows.push({ key, start, valueStart, valueEnd, end: index });
    if (text[index] === ',') { index += 1; continue; }
    if (text[index] === '}') return rows;
    throw new SettingsError('invalidJson', 'settings.json member has no separator');
  }
  throw new SettingsError('invalidJson', 'settings.json object is incomplete');
}

function parseStrictObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new SettingsError('invalidJson', 'settings.json is not strict JSON'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SettingsError('invalidTopLevel', 'settings.json top level is not an object');
  return parsed as Record<string, unknown>;
}

export interface SettingsInspection {
  statusLineText: string | null;
  command: string | null;
}

export function inspectSettingsText(text: string): SettingsInspection {
  const parsed = parseStrictObject(text);
  const top = objectMembers(text);
  const member = top.find((item) => item.key === 'statusLine');
  if (!member) return { statusLineText: null, command: null };
  const statusLine = parsed.statusLine;
  if (statusLine === null || typeof statusLine !== 'object' || Array.isArray(statusLine)
    || (statusLine as Record<string, unknown>).type !== 'command' || typeof (statusLine as Record<string, unknown>).command !== 'string') {
    throw new SettingsError('invalidStatusLine', 'statusLine must be a command object with a string command');
  }
  return { statusLineText: text.slice(member.start, member.end), command: (statusLine as Record<string, unknown>).command as string };
}

function commandSpan(text: string, statusLine: MemberSpan): MemberSpan {
  const nested = objectMembers(text, statusLine.valueStart, statusLine.valueEnd);
  const command = nested.find((item) => item.key === 'command');
  if (!command || text[command.valueStart] !== '"') throw new SettingsError('invalidStatusLine', 'statusLine command is not a string');
  return command;
}

export interface SettingsEditResult { text: string; previousStatusLine: string | null; installedStatusLine: string }

export function editSettingsText(text: string, hookCommand: string): SettingsEditResult {
  inspectSettingsText(text);
  const top = objectMembers(text);
  const member = top.find((item) => item.key === 'statusLine');
  if (member) {
    const command = commandSpan(text, member);
    const edited = text.slice(0, command.valueStart) + JSON.stringify(hookCommand) + text.slice(command.valueEnd);
    const changedTop = objectMembers(edited);
    const changed = changedTop.find((item) => item.key === 'statusLine');
    if (!changed) throw new SettingsError('invalidStatusLine', 'statusLine edit failed');
    return { text: edited, previousStatusLine: text.slice(member.start, member.end), installedStatusLine: edited.slice(changed.start, changed.end) };
  }
  const close = text.lastIndexOf('}');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const multiline = text.slice(0, close).includes('\n');
  const existingIndent = /(?:^|\r?\n)([ \t]+)"/.exec(text)?.[1] ?? '  ';
  const memberText = `"statusLine": { "type": "command", "command": ${JSON.stringify(hookCommand)} }`;
  const hasMembers = top.length > 0;
  const insertion = multiline ? `${hasMembers ? ',' : ''}${eol}${existingIndent}${memberText}` : `${hasMembers ? ', ' : ''}${memberText}`;
  const insertAt = hasMembers ? top[top.length - 1]!.valueEnd : close;
  const edited = text.slice(0, insertAt) + insertion + text.slice(insertAt);
  parseStrictObject(edited);
  return { text: edited, previousStatusLine: null, installedStatusLine: memberText };
}

export function newSettingsText(hookCommand: string): SettingsEditResult {
  const member = `"statusLine": { "type": "command", "command": ${JSON.stringify(hookCommand)} }`;
  return { text: `{\n  ${member}\n}\n`, previousStatusLine: null, installedStatusLine: member };
}

export function restoreSettingsText(text: string, record: StatuslineInstallRecord): string {
  const inspection = inspectSettingsText(text);
  if (inspection.command !== record.hookCommand) throw new SettingsError('hookChanged', 'statusLine command changed after install');
  const top = objectMembers(text);
  const member = top.find((item) => item.key === 'statusLine');
  if (!member) throw new SettingsError('hookChanged', 'statusLine command is missing');
  if (record.previousStatusLine !== null) return text.slice(0, member.start) + record.previousStatusLine + text.slice(member.end);
  if (top.length === 1) {
    const lineBreak = text.lastIndexOf('\n', member.start - 1);
    if (lineBreak >= 0) {
      const insertionStart = lineBreak > 0 && text[lineBreak - 1] === '\r' ? lineBreak - 1 : lineBreak;
      return text.slice(0, insertionStart) + text.slice(member.end);
    }
    return text.slice(0, member.start) + text.slice(member.end);
  }
  let removeStart = member.start;
  let removeEnd = member.end;
  let after = removeEnd;
  while (after < text.length && whitespace(text[after])) after += 1;
  if (text[after] === ',') return text.slice(0, removeStart) + text.slice(after + 1);
  let before = removeStart - 1;
  while (before >= 0 && whitespace(text[before])) before -= 1;
  if (text[before] === ',') {
    removeStart = before;
    removeEnd = member.valueEnd;
  } else {
    if (text[after] === ',') removeEnd = after + 1;
  }
  return text.slice(0, removeStart) + text.slice(removeEnd);
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

function quoteShell(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

export function hookCommandForStore(storeOverride: string | undefined, env: NodeJS.ProcessEnv): string {
  const selected = storeOverride ?? env.AIPLANAUDIT_HOME ?? resolveOwnFolders().data;
  return `aiplanaudit statusline --store ${quoteShell(path.resolve(selected))}`;
}

export type SettingsWriteStep = 'recordFolderCreated' | 'recordTemporaryWritten' | 'recordTemporarySynced' | 'recordRenamed'
  | 'recordFolderSynced' | 'recordUnlinked' | 'settingsAttributesCopied' | 'settingsTemporaryWritten' | 'settingsTemporaryModeSet'
  | 'settingsTemporarySynced' | 'settingsCompared' | 'settingsRenamed' | 'settingsFolderSynced' | 'settingsUnlinked';

export interface SettingsWriteHooks {
  afterStep?: (step: SettingsWriteStep, file: string) => void | Promise<void>;
  setOwnership?: (file: string, uid: number, gid: number) => void | Promise<void>;
  copyAttributes?: (from: string, to: string) => void | Promise<void>;
  // Tests only: the cp paths tried in order and the time limit of each cp run.
  copyTool?: { candidates?: string[]; timeoutMs?: number };
}

async function afterStep(hooks: SettingsWriteHooks | undefined, step: SettingsWriteStep, file: string): Promise<void> {
  await hooks?.afterStep?.(step, file);
}

interface TargetState {
  text: string | null;
  // The regular file that holds the settings: the settings path itself, or the file a settings link resolves to.
  writePath: string;
  linked: boolean;
  mode: number;
  uid?: number;
  gid?: number;
  nlink: number;
  dev?: number;
  ino?: number;
}

const randomTemporary = (file: string): string => path.join(path.dirname(file), `.${path.basename(file)}.aiplanaudit-${randomBytes(12).toString('hex')}.tmp`);

async function syncFolder(folder: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(folder, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

const unsafeSettingsLink = (): SettingsError => new SettingsError('settingsSymlink',
  'settings.json is a symbolic link that does not resolve to a file inside the user home owned by the same user; edit it manually');
const writableLinkFolder = (): SettingsError => new SettingsError('settingsSymlink',
  'settings.json is a symbolic link. A folder on the path from its target to your home folder permits group or other write access. Edit settings.json manually');

// Every folder from the linked file's folder up to the home must be writable by its owner only, so no one else can swap
// the file or a folder on its path while the edit runs. A sticky world-writable folder is refused too.
async function assertPrivateFolders(folder: string, home: string): Promise<void> {
  for (let current = folder; ; current = path.dirname(current)) {
    let details;
    try { details = await stat(current); } catch { throw unsafeSettingsLink(); }
    if ((details.mode & 0o022) !== 0) throw writableLinkFolder();
    if (current === home || path.dirname(current) === current) return;
  }
}

// A settings link is kept: the edit is written to the file it resolves to, never to the link. With a home the link must
// resolve inside that home to a file whose folder the home owner owns; without one (the re-read just before the rename)
// the caller compares the resolved path and inode with the first read instead.
async function linkedSettingsPath(file: string, home: string | undefined): Promise<string> {
  let resolved: string;
  try { resolved = await realpath(file); } catch { throw unsafeSettingsLink(); }
  if (home === undefined) return resolved;
  let homeStats; let folderStats;
  try { [homeStats, folderStats] = await Promise.all([stat(await realpath(home)), stat(path.dirname(resolved))]); }
  catch { throw unsafeSettingsLink(); }
  const resolvedHome = await realpath(home);
  if (!pathIsInsideOrEqual(resolvedHome, resolved) || !configFolderOwnerMatches(homeStats.uid, folderStats.uid)) throw unsafeSettingsLink();
  await assertPrivateFolders(path.dirname(resolved), resolvedHome);
  return resolved;
}

async function targetState(file: string, home?: string): Promise<TargetState> {
  try {
    let writePath = file;
    let details = await lstat(file);
    const linked = details.isSymbolicLink();
    if (linked) {
      writePath = await linkedSettingsPath(file, home);
      details = await lstat(writePath);
    }
    if (!details.isFile()) throw new SettingsError('settingsUnreadable', 'settings.json is not a regular file', 3);
    if (details.nlink > 1) throw new SettingsError('settingsHardlink', 'settings.json has more than one hard link; edit it manually');
    return { text: await readFile(writePath, 'utf8'), writePath, linked, mode: details.mode & 0o7777, uid: details.uid, gid: details.gid,
      nlink: details.nlink, dev: details.dev, ino: details.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: null, writePath: file, linked: false, mode: 0o600, nlink: 0 };
    if (error instanceof SettingsError) throw error;
    throw new SettingsError('settingsUnreadable', 'settings.json cannot be read', 3);
  }
}

function sameTarget(expected: TargetState, current: TargetState): boolean {
  if (expected.text !== current.text) return false;
  if (expected.text === null) return current.text === null;
  return expected.writePath === current.writePath && expected.linked === current.linked
    && expected.mode === current.mode && expected.uid === current.uid && expected.gid === current.gid
    && expected.nlink === current.nlink && expected.dev === current.dev && expected.ino === current.ino;
}

const copyTimeoutMs = 10_000;

interface CopyRun { code: number | null; output: string }

// Runs cp without a shell. Past the time limit the child is killed with SIGKILL and the run fails at once, without
// waiting for a child stuck in the kernel to exit, so the store lock is never held past the limit.
function runCopyTool(file: string, args: string[], timeoutMs: number): Promise<CopyRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
    let output = '';
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const timer = setTimeout(() => finish(() => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      reject(new Error(`${file} did not finish within ${timeoutMs / 1000} seconds`));
    }), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.once('error', (error) => finish(() => reject(error)));
    child.once('close', (code) => finish(() => resolve({ code, output })));
  });
}

const firstLine = (text: string): string => (text.split('\n').map((line) => line.trim()).find(Boolean) ?? '').slice(0, 300);

async function firstExecutable(candidates: string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* try the next one */ }
  }
  return undefined;
}

// What carries the settings file's extended attributes and ACL to the edited file. 'none' means this system has no cp
// that can: the edit then keeps mode and owner only, as before attributes were carried, and the user is told.
export type AttributeCopier = { kind: 'cp'; run: (from: string, to: string) => Promise<void> } | { kind: 'none' };

const linuxNeeds = ['--attributes-only', '--preserve', '--no-dereference'];
const probed = new Map<string, Promise<boolean>>();

// A harmless probe, once per cp path: GNU and uutils cp list every option the copy needs in their help; busybox and
// toybox cp answer the help but lack --attributes-only. A help run that fails or hangs cannot tell the two apart, so the
// edit is refused rather than made without the attributes.
function linuxCopyToolSupports(file: string, timeoutMs: number): Promise<boolean> {
  let pending = probed.get(file);
  if (!pending) {
    pending = runCopyTool(file, ['--help'], timeoutMs).then((result) => {
      if (linuxNeeds.every((option) => result.output.includes(option))) return true;
      if (result.code === 0) return false;
      throw new Error(firstLine(result.output) || `${file} --help exited ${result.code}`);
    });
    probed.set(file, pending);
    pending.catch(() => probed.delete(file));
  }
  return pending;
}

const attributesRefused = (detail?: string): SettingsError => new SettingsError('settingsAttributes',
  `cannot preserve settings.json extended attributes or access-control entries. Nothing was written${detail ? ` (${detail})` : ''}`, 3);

// The edit replaces the file by a rename, so the new file must first carry what the old one had. Node has no call for
// extended attributes or ACLs, so the platform's own cp, by fixed path only, copies them onto the private temporary
// before any content is written: GNU or uutils cp copies mode, ACL and extended attributes only (--attributes-only);
// macOS /bin/cp -p copies mode, flags, ACL and extended attributes, with the old content, which the edit then truncates.
export async function settingsAttributeCopier(hooks?: SettingsWriteHooks): Promise<AttributeCopier> {
  if (hooks?.copyAttributes) {
    const copy = hooks.copyAttributes;
    return { kind: 'cp', run: async (from, to) => { await copy(from, to); } };
  }
  const timeoutMs = hooks?.copyTool?.timeoutMs ?? copyTimeoutMs;
  const defaults = process.platform === 'linux' ? ['/usr/bin/cp', '/bin/cp'] : process.platform === 'darwin' ? ['/bin/cp'] : [];
  const cp = await firstExecutable(hooks?.copyTool?.candidates ?? defaults);
  if (cp === undefined) return { kind: 'none' };
  let args: (from: string, to: string) => string[];
  if (process.platform === 'darwin') args = (from, to) => ['-p', '--', from, to];
  else {
    let supported: boolean;
    try { supported = await linuxCopyToolSupports(cp, timeoutMs); }
    catch (error) { throw attributesRefused(firstLine((error as Error).message)); }
    if (!supported) return { kind: 'none' };
    args = (from, to) => ['--attributes-only', '--preserve=mode,xattr', '--no-dereference', '--', from, to];
  }
  return { kind: 'cp', run: async (from, to) => {
    const result = await runCopyTool(cp, args(from, to), timeoutMs);
    if (result.code !== 0) throw new Error(firstLine(result.output) || `${cp} exited ${result.code}`);
  } };
}

// One operation's attribute copy: the copier is found once, when a write first needs it, and notKept records that an
// existing settings file was written without its extended attributes and ACL because this system has no cp that can.
interface AttributeCopy { copier: () => Promise<AttributeCopier>; notKept: boolean }

function attributeCopy(hooks?: SettingsWriteHooks): AttributeCopy {
  let pending: Promise<AttributeCopier> | undefined;
  return { copier: () => (pending ??= settingsAttributeCopier(hooks)), notKept: false };
}

async function atomicWrite(file: string, expected: TargetState, contents: string, copy: AttributeCopy,
  hooks?: SettingsWriteHooks): Promise<void> {
  const destination = expected.text === null ? file : expected.writePath;
  const temporary = randomTemporary(destination);
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    if (expected.text !== null) {
      const copier = await copy.copier();
      if (copier.kind === 'cp') {
        try { await copier.run(destination, temporary); }
        catch (error) { throw attributesRefused(firstLine((error as Error).message)); }
      } else copy.notKept = true;
      await afterStep(hooks, 'settingsAttributesCopied', temporary);
      await handle.truncate(0);
    }
    await handle.writeFile(contents);
    await afterStep(hooks, 'settingsTemporaryWritten', temporary);
    await handle.chmod(expected.mode);
    if (expected.text !== null && expected.uid !== undefined && expected.gid !== undefined) {
      try {
        if (hooks?.setOwnership) await hooks.setOwnership(temporary, expected.uid, expected.gid);
        else await handle.chown(expected.uid, expected.gid);
      }
      catch { throw new SettingsError('settingsOwnership', 'settings.json owner or group cannot be preserved', 3); }
    }
    await afterStep(hooks, 'settingsTemporaryModeSet', temporary);
    await handle.sync();
    await afterStep(hooks, 'settingsTemporarySynced', temporary);
    await handle.close();
    handle = undefined;
    const current = await targetState(file);
    await afterStep(hooks, 'settingsCompared', file);
    if (!sameTarget(expected, current)) throw new SettingsError('settingsChanged', 'settings.json changed during the edit', 3);
    await rename(temporary, destination);
    await afterStep(hooks, 'settingsRenamed', file);
    await syncFolder(path.dirname(destination));
    await afterStep(hooks, 'settingsFolderSynced', path.dirname(destination));
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}

async function ensurePrivateFolder(folder: string, hooks?: SettingsWriteHooks): Promise<void> {
  try { await stat(folder); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(folder, { recursive: true, mode: 0o700 });
  }
  await afterStep(hooks, 'recordFolderCreated', folder);
}

async function writeRecord(file: string, record: StatuslineInstallRecord, hooks?: SettingsWriteHooks): Promise<void> {
  const temporary = randomTemporary(file);
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(record));
    await handle.chmod(0o600);
    await afterStep(hooks, 'recordTemporaryWritten', temporary);
    await handle.sync();
    await afterStep(hooks, 'recordTemporarySynced', temporary);
    await handle.close();
    handle = undefined;
    await rename(temporary, file);
    await afterStep(hooks, 'recordRenamed', file);
    await syncFolder(path.dirname(file));
    await afterStep(hooks, 'recordFolderSynced', path.dirname(file));
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}

async function unlinkDurably(file: string, hooks?: SettingsWriteHooks, settings = false): Promise<void> {
  await unlink(file);
  await afterStep(hooks, settings ? 'settingsUnlinked' : 'recordUnlinked', file);
  await syncFolder(path.dirname(file));
  await afterStep(hooks, settings ? 'settingsFolderSynced' : 'recordFolderSynced', path.dirname(file));
}

async function commandExists(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<boolean> {
  const names = platform === 'win32' ? ['aiplanaudit.cmd', 'aiplanaudit.exe', 'aiplanaudit'] : ['aiplanaudit'];
  for (const folder of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) for (const name of names) {
    try { await access(path.join(folder, name), constants.X_OK); return true; } catch { /* keep looking */ }
  }
  return false;
}

export interface SettingsOperationInput extends SettingsTargetInput { storeOverride?: string; yes?: boolean; writeHooks?: SettingsWriteHooks }
export interface SettingsOperationResult {
  action: 'installed' | 'removed' | 'nothing'; path: string; before: string | null; after: string | null;
  // The file the bytes go to when the settings path is a symbolic link.
  linkedTo?: string;
  // An existing settings file is or was written without its extended attributes and ACL (no usable cp here).
  attributesNotKept?: boolean;
}

const linkedTo = (state: TargetState): { linkedTo?: string } => (state.linked ? { linkedTo: state.writePath } : {});

// After a failed edit: did the new bytes reach the file the edit writes to? Read straight from that file, so a link
// retargeted mid-edit cannot hide the answer; a read that fails counts as not landed.
async function editLanded(destination: string, expected: string | null): Promise<boolean> {
  try { return (await readFile(destination, 'utf8')) === expected; }
  catch (error) { return expected === null && (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export function configFolderOwnerMatches(homeUid: number, folderUid: number): boolean {
  return homeUid === folderUid;
}

function pathIsInsideOrEqual(home: string, candidate: string): boolean {
  const relative = path.relative(home, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function validateTarget(input: SettingsOperationInput, needsCommand: boolean): Promise<{ target: string; folder: string }> {
  if (input.platform === 'win32') throw new SettingsError('nativeWindows', 'native Windows statusline editing is not available in this version');
  const unresolvedTarget = resolveSettingsTarget(input);
  let target = unresolvedTarget;
  let folder = path.dirname(target);
  let folderStats;
  try { folderStats = await lstat(folder); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new SettingsError('configFolderMissing', 'Claude config folder does not exist');
    throw new SettingsError('settingsUnreadable', 'Claude config folder cannot be read', 3);
  }
  let resolvedFolder: string;
  let resolvedHome: string;
  try {
    [resolvedFolder, resolvedHome] = await Promise.all([realpath(folder), realpath(input.home)]);
  } catch {
    if (folderStats.isSymbolicLink()) throw new SettingsError('configFolderSymlink', 'Claude config folder symbolic link cannot be resolved safely');
    throw new SettingsError('settingsUnreadable', 'Claude config folder cannot be resolved', 3);
  }
  if (path.resolve(folder) !== resolvedFolder) {
    let resolvedFolderStats;
    let resolvedHomeStats;
    try {
      [resolvedFolderStats, resolvedHomeStats] = await Promise.all([stat(resolvedFolder), stat(resolvedHome)]);
    } catch {
      throw new SettingsError('configFolderSymlink', 'Claude config folder symbolic link cannot be inspected safely');
    }
    if (!resolvedFolderStats.isDirectory() || !pathIsInsideOrEqual(resolvedHome, resolvedFolder)
      || !configFolderOwnerMatches(resolvedHomeStats.uid, resolvedFolderStats.uid)) {
      throw new SettingsError('configFolderSymlink', 'Claude config folder symbolic link must resolve to a folder owned by the same user inside their home');
    }
    folder = resolvedFolder;
    target = path.join(resolvedFolder, path.basename(unresolvedTarget));
    folderStats = resolvedFolderStats;
  }
  if (!folderStats.isDirectory()) throw new SettingsError('configFolderMissing', 'Claude config folder does not exist');
  if ((folderStats.mode & 0o444) === 0) throw new SettingsError('settingsUnreadable', `settings file folder is not readable: ${target}`, 3);
  try { await access(folder, constants.R_OK); }
  catch { throw new SettingsError('settingsUnreadable', `settings file folder is not readable: ${target}`, 3); }
  if (needsCommand && !(await commandExists(input.env, input.platform))) throw new SettingsError('commandNotFound', 'aiplanaudit was not found on PATH');
  return { target, folder };
}

async function validateRecordedTarget(input: SettingsOperationInput, target: string): Promise<{ target: string; folder: string }> {
  const folder = path.dirname(target);
  let resolvedFolder: string;
  let resolvedHome: string;
  try { [resolvedFolder, resolvedHome] = await Promise.all([realpath(folder), realpath(input.home)]); }
  catch { throw new SettingsError('configFolderSymlink', 'recorded Claude config folder cannot be resolved safely'); }
  const [folderStats, homeStats] = await Promise.all([stat(resolvedFolder), stat(resolvedHome)]);
  if (resolvedFolder !== folder || !folderStats.isDirectory() || !pathIsInsideOrEqual(resolvedHome, resolvedFolder)
    || !configFolderOwnerMatches(homeStats.uid, folderStats.uid)) {
    throw new SettingsError('configFolderSymlink', 'recorded Claude config folder is no longer safe');
  }
  return { target, folder };
}

async function restoreRecord(file: string, prior: StatuslineInstallRecord | undefined,
  hooks?: SettingsWriteHooks): Promise<void> {
  if (prior) await writeRecord(file, prior, hooks);
  else {
    try { await unlinkDurably(file, hooks); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

const readTarget = targetState;

// Install created the file, so remove would delete it; a link put there since is the user's and is never deleted.
const linkedAfterInstall = (): SettingsError => new SettingsError('settingsSymlink',
  'settings.json became a symbolic link after install; remove the statusLine member manually');

async function validateMutation(target: string, configFolder: string, current: TargetState): Promise<void> {
  const folder = current.linked ? path.dirname(current.writePath) : configFolder;
  const folderStats = await stat(folder).catch(() => undefined);
  if (!folderStats || (folderStats.mode & 0o222) === 0) {
    throw new SettingsError('settingsUnwritable', `settings file folder is not writable: ${target}`, 3);
  }
  try { await access(folder, constants.W_OK); }
  catch { throw new SettingsError('settingsUnwritable', `settings file folder is not writable: ${target}`, 3); }
  if (current.text === null) return;
  if ((current.mode & 0o222) === 0) throw new SettingsError('settingsUnwritable', `settings file is not writable: ${target}`, 3);
  try { await access(current.writePath, constants.W_OK); }
  catch { throw new SettingsError('settingsUnwritable', `settings file is not writable: ${target}`, 3); }
}

function assertRecordPath(record: StatuslineInstallRecord | undefined, target: string): void {
  if (record && record.settingsPathHash !== digest(target)) {
    throw new SettingsError('installRecordPathConflict', 'the store belongs to another settings file; use one --store per config folder');
  }
}

async function recoverPending(record: StatuslineInstallRecord, target: string, current: TargetState,
  input: SettingsOperationInput, copy: AttributeCopy): Promise<'installed' | 'removed'> {
  const recordFile = installRecordPath(input.storeOverride);
  const currentHash = current.text === null ? null : digest(current.text);
  if ((record.operation ?? 'install') === 'install') {
    if (currentHash !== record.afterHash) {
      if (currentHash !== (record.beforeHash ?? null)) {
        throw new SettingsError('settingsChanged', 'settings.json changed during recovery', 3);
      }
      const edit = current.text === null ? newSettingsText(record.hookCommand) : editSettingsText(current.text, record.hookCommand);
      if (digest(edit.text) !== record.afterHash) throw new SettingsError('settingsChanged', 'settings.json cannot be recovered safely', 3);
      await atomicWrite(target, current, edit.text, copy, input.writeHooks);
    }
    await writeRecord(recordFile, { ...record, state: 'committed', operation: 'install' }, input.writeHooks);
    return 'installed';
  }
  const restoreHash = record.restoreHash ?? null;
  if (currentHash !== restoreHash) {
    if (currentHash !== record.afterHash || current.text === null) {
      throw new SettingsError('settingsChanged', 'settings.json changed during recovery', 3);
    }
    if (restoreHash === null) {
      if (current.linked) throw linkedAfterInstall();
      await unlinkDurably(target, input.writeHooks, true);
    }
    else {
      const restored = restoreSettingsText(current.text, record);
      if (digest(restored) !== restoreHash) throw new SettingsError('settingsChanged', 'settings.json cannot be recovered safely', 3);
      await atomicWrite(target, current, restored, copy, input.writeHooks);
    }
  }
  await unlinkDurably(recordFile, input.writeHooks);
  return 'removed';
}

export async function installStatusline(input: SettingsOperationInput): Promise<SettingsOperationResult> {
  const { target, folder } = await validateTarget(input, true);
  let current = await readTarget(target, input.home);
  const hookCommand = hookCommandForStore(input.storeOverride, input.env);
  let inspection = current.text === null ? { statusLineText: null, command: null } : inspectSettingsText(current.text);
  let existingRecord = await readInstallRecord(input.storeOverride);
  assertRecordPath(existingRecord, target);
  if (existingRecord?.state !== 'pending' && inspection.command === hookCommand) {
    return { action: 'nothing', path: target, before: inspection.statusLineText, after: inspection.statusLineText };
  }
  if (!input.yes) throw new SettingsError('consentRequired', 'installation needs --yes or y on a terminal', 1);
  const recordFile = installRecordPath(input.storeOverride);
  const copy = attributeCopy(input.writeHooks);
  await ensurePrivateFolder(path.dirname(recordFile), input.writeHooks);
  const release = await acquireStoreLock(path.dirname(recordFile));
  try {
    current = await readTarget(target, input.home);
    inspection = current.text === null ? { statusLineText: null, command: null } : inspectSettingsText(current.text);
    existingRecord = await readInstallRecord(input.storeOverride);
    assertRecordPath(existingRecord, target);
    if (existingRecord?.state === 'pending') {
      await recoverPending(existingRecord, target, current, input, copy);
      current = await readTarget(target, input.home);
      inspection = current.text === null ? { statusLineText: null, command: null } : inspectSettingsText(current.text);
      existingRecord = await readInstallRecord(input.storeOverride);
    }
    if (inspection.command === hookCommand) {
      return { action: 'nothing', path: target, before: inspection.statusLineText, after: inspection.statusLineText, ...linkedTo(current) };
    }
    await validateMutation(target, folder, current);
  const edit = current.text === null ? newSettingsText(hookCommand) : editSettingsText(current.text, hookCommand);
  const record: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: digest(target),
    resolvedSettingsPath: target,
    fileExisted: current.text !== null, previousStatusLine: edit.previousStatusLine, installedStatusLine: edit.installedStatusLine,
      afterHash: digest(edit.text), beforeHash: current.text === null ? null : digest(current.text), previousCommand: inspection.command,
      hookCommand, state: 'pending', operation: 'install' };
    await writeRecord(recordFile, record, input.writeHooks);
    try { await atomicWrite(target, current, edit.text, copy, input.writeHooks); }
    catch (error) {
      if (!(await editLanded(current.text === null ? target : current.writePath, edit.text))) {
        await restoreRecord(recordFile, existingRecord, input.writeHooks).catch(() => undefined);
      }
      throw error;
    }
    await writeRecord(recordFile, { ...record, state: 'committed' }, input.writeHooks);
  return { action: 'installed', path: target, before: edit.previousStatusLine, after: edit.installedStatusLine, ...linkedTo(current),
    ...(copy.notKept ? { attributesNotKept: true } : {}) };
  } finally { await release(); }
}

export async function previewStatuslineInstall(input: SettingsOperationInput): Promise<SettingsOperationResult> {
  const { target } = await validateTarget(input, true);
  const current = await readTarget(target, input.home);
  const hookCommand = hookCommandForStore(input.storeOverride, input.env);
  const inspection = current.text === null ? { statusLineText: null, command: null } : inspectSettingsText(current.text);
  const existingRecord = await readInstallRecord(input.storeOverride);
  if (existingRecord && existingRecord.settingsPathHash !== digest(target)) {
    throw new SettingsError('installRecordPathConflict', 'the store belongs to another settings file; use one --store per config folder');
  }
  if (inspection.command === hookCommand) {
    return { action: 'nothing', path: target, before: inspection.statusLineText, after: inspection.statusLineText, ...linkedTo(current) };
  }
  const edit = current.text === null ? newSettingsText(hookCommand) : editSettingsText(current.text, hookCommand);
  const notKept = current.text !== null && (await settingsAttributeCopier(input.writeHooks)).kind === 'none';
  return { action: 'installed', path: target, before: edit.previousStatusLine, after: edit.installedStatusLine, ...linkedTo(current),
    ...(notKept ? { attributesNotKept: true } : {}) };
}

export async function removeStatusline(input: SettingsOperationInput): Promise<SettingsOperationResult> {
  let record = await readInstallRecord(input.storeOverride);
  let selected: { target: string; folder: string };
  try { selected = await validateTarget(input, false); }
  catch (error) {
    if (!record?.resolvedSettingsPath) throw error;
    selected = await validateRecordedTarget(input, record.resolvedSettingsPath);
  }
  if (record?.resolvedSettingsPath && digest(selected.target) !== record.settingsPathHash) {
    selected = await validateRecordedTarget(input, record.resolvedSettingsPath);
  }
  const { target, folder } = selected;
  let current = await readTarget(target, input.home);
  if (!record) {
    const inspection = current.text === null ? { statusLineText: null, command: null } : inspectSettingsText(current.text);
    if (inspection.command?.startsWith('aiplanaudit statusline')) throw new SettingsError('missingInstallRecord', 'remove the statusLine member manually because the install record is missing');
    return { action: 'nothing', path: target, before: inspection.statusLineText, after: inspection.statusLineText };
  }
  if (digest(target) !== record.settingsPathHash) throw new SettingsError('missingInstallRecord', 'install record belongs to another settings path');
  const recordFile = installRecordPath(input.storeOverride);
  const copy = attributeCopy(input.writeHooks);
  const notKept = (): { attributesNotKept?: true } => (copy.notKept ? { attributesNotKept: true } : {});
  await ensurePrivateFolder(path.dirname(recordFile), input.writeHooks);
  const release = await acquireStoreLock(path.dirname(recordFile));
  try {
    current = await readTarget(target, input.home);
    record = await readInstallRecord(input.storeOverride);
    if (!record) {
      const inspection = current.text === null ? { statusLineText: null, command: null } : inspectSettingsText(current.text);
      if (inspection.command?.startsWith('aiplanaudit statusline')) throw new SettingsError('missingInstallRecord', 'remove the statusLine member manually because the install record is missing');
      return { action: 'nothing', path: target, before: inspection.statusLineText, after: inspection.statusLineText };
    }
    if (digest(target) !== record.settingsPathHash) throw new SettingsError('missingInstallRecord', 'install record belongs to another settings path');
    if (record.state === 'pending') {
      await validateMutation(target, folder, current);
      const pendingResult = await recoverPending(record, target, current, input, copy);
      if (pendingResult === 'removed') {
        return { action: 'removed', path: target, before: record.installedStatusLine, after: record.previousStatusLine, ...linkedTo(current),
          ...notKept() };
      }
      current = await readTarget(target, input.home);
      record = await readInstallRecord(input.storeOverride);
      if (!record) throw new SettingsError('missingInstallRecord', 'install record is missing after recovery');
    }
    if (current.text === null) throw new SettingsError('hookChanged', 'settings.json is missing');
    await validateMutation(target, folder, current);
    const deleteFile = !record.fileExisted && digest(current.text) === record.afterHash;
    if (deleteFile && current.linked) throw linkedAfterInstall();
    const restored = deleteFile ? null : restoreSettingsText(current.text, record);
    const pending: StatuslineInstallRecord = { ...record, state: 'pending', operation: 'remove',
      restoreHash: restored === null ? null : digest(restored) };
    await writeRecord(recordFile, pending, input.writeHooks);
    try {
      if (restored === null) {
        const immediatelyBeforeUnlink = await readTarget(target, input.home);
        if (!sameTarget(current, immediatelyBeforeUnlink)) {
          throw new SettingsError('settingsChanged', 'settings.json changed during the edit', 3);
        }
        await unlinkDurably(target, input.writeHooks, true);
      } else await atomicWrite(target, current, restored, copy, input.writeHooks);
    } catch (error) {
      if (!(await editLanded(restored === null ? target : current.writePath, restored))) {
        await restoreRecord(recordFile, record, input.writeHooks).catch(() => undefined);
      }
      throw error;
    }
    await unlinkDurably(recordFile, input.writeHooks);
    return { action: 'removed', path: target, before: record.installedStatusLine, after: record.previousStatusLine, ...linkedTo(current),
      ...notKept() };
  } finally { await release(); }
}
