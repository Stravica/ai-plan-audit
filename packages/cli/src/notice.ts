import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolveOwnFolders } from '../../engine/src/platform/index.js';

export function noticeLines(storePath: string): string[] {
  return [
    'AI Plan Audit reads local usage files written by supported coding tools.',
    'It never reads prompts, responses, credentials, browser cookies or unrelated app data.',
    'Telemetry sending is off in this build. The telemetry choice is on by default. View the aggregate payload with `aiplanaudit telemetry show`. Run `aiplanaudit telemetry off` to turn the choice off. This also clears queued snapshots.',
    `Your local store is ${storePath}.`,
    'History is kept from each run or statusline tick onward; no scheduler is installed, and `aiplanaudit statusline install` keeps Claude usage continuous.',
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
