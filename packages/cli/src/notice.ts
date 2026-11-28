import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolveOwnFolders } from '../../engine/src/platform/index.js';

export function noticeLines(storePath: string): string[] {
  return [
    'AI Plan Audit reads local usage files written by supported coding tools.',
    'It copies whole Cursor and Codex databases into the data folder under vendor-copies on your computer to read usage fields. Copies include Cursor message text, sign-in keys and account email, none saved to the store; the tool tries to remove each copy after reading. stderr reports failed removals with paths; stderr and `aiplanaudit doctor` report leftover counts, failures to open or list vendor-copies and, on macOS and Linux, run folders that cannot be opened.',
    'Telemetry sending is off in this build. The telemetry choice is on by default. View the aggregate payload with `aiplanaudit telemetry show`. Run `aiplanaudit telemetry off` to turn the choice off. This also clears queued snapshots.',
    `Your local store is ${storePath}.`,
    'Each scan adds usage history and Codex scans add Codex quota history; no scheduler is installed, and `aiplanaudit statusline install`, unavailable on native Windows, adds Claude quota history (rate-limit percentages and reset times only). With no run and no statusline for longer than the clean-up window set by a vendor, history for that window is lost.',
  ];
}

export async function showFirstRunNotice(store?: string): Promise<void> {
  const storePath = resolveOwnFolders(store).data;
  const marker = path.join(storePath, '.first-run-notice');
  await mkdir(storePath, { recursive: true });
  try {
    await writeFile(marker, 'shown\n', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw error;
  }
  for (const line of noticeLines(storePath)) process.stderr.write(`${line}\n`);
}
