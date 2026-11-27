import { open, readFile, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const LOCK_STALE_MS = 5 * 60 * 1000;
export const LOCK_WAIT_MS = 2_000;

interface LockBody {
  pid: number;
  createdAt: number;
  host?: string;
}

const pause = async (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function ownerDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export type LockState =
  | { kind: 'none' }
  | { kind: 'liveLocal'; pid: number }
  | { kind: 'deadLocal'; pid: number }
  | { kind: 'remote'; ageMs: number; stale: boolean }
  | { kind: 'unreadable'; ageMs: number; stale: boolean };

export async function inspectLockState(folder: string, now = Date.now()): Promise<LockState> {
  const lockPath = path.join(folder, 'store.lock');
  try {
    const body = JSON.parse(await readFile(lockPath, 'utf8')) as LockBody;
    if (!Number.isInteger(body.pid) || !Number.isFinite(body.createdAt)) throw new Error('invalid lock body');
    const local = body.host === undefined || body.host === os.hostname();
    if (local) return ownerDead(body.pid) ? { kind: 'deadLocal', pid: body.pid } : { kind: 'liveLocal', pid: body.pid };
    const ageMs = Math.max(0, now - body.createdAt);
    return { kind: 'remote', ageMs, stale: ageMs > LOCK_STALE_MS };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
    try {
      const details = await stat(lockPath);
      const ageMs = Math.max(0, now - details.mtimeMs);
      return { kind: 'unreadable', ageMs, stale: ageMs > LOCK_STALE_MS };
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
      throw statError;
    }
  }
}

const stale = (state: LockState): boolean => {
  return state.kind === 'deadLocal' || ((state.kind === 'remote' || state.kind === 'unreadable') && state.stale);
};

export async function acquireStoreLock(folder: string, waitMs = LOCK_WAIT_MS): Promise<() => Promise<void>> {
  const lockPath = path.join(folder, 'store.lock');
  const deadline = Date.now() + waitMs;
  const pollMs = Math.min(50, Math.max(5, Math.floor(waitMs / 5)));
  let attempted = false;
  while (true) {
    if (attempted && Date.now() >= deadline) throw new Error(`store locked past ${waitMs} ms timeout`);
    attempted = true;
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now(), host: os.hostname() }));
      await handle.close();
      return async () => {
        try { await unlink(lockPath); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const state = await inspectLockState(folder);
      if (state.kind === 'none') continue;
      if (stale(state)) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`store locked past ${waitMs} ms timeout`);
      await pause(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }
  }
}
