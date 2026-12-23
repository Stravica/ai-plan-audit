import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolveOwnFolders } from '../../engine/src/platform/index.js';
import { environmentOptOut } from '../../engine/src/telemetry/index.js';
import { updateCheckOptOut } from '../../engine/src/update/index.js';

export function noticeLines(storePath: string): string[] {
  return [
    'AI Plan Audit reads local usage files written by supported coding tools.',
    'It copies whole Cursor and Codex databases into the data folder under vendor-copies on your computer to read usage fields. Copies include Cursor message text, sign-in keys and account email, none saved to the store; the tool tries to remove each copy after reading. stderr reports failed removals with paths; stderr and `aiplanaudit doctor` report leftover counts, failures to open or list vendor-copies and run folders that cannot be opened.',
    'Telemetry is on by default but sends nothing on this first run. After ordinary command output, at most one send run per UTC day posts one snapshot for each UTC day (today and any kept days). `aiplanaudit telemetry show` prints exactly what would be sent. To stop, run `aiplanaudit telemetry off`, or set `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off`.',
    'Update checks are on by default, but this first run makes no update request. On later runs, automatic checks request one release file after ordinary command output, at most once every 24 hours. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`.',
    `Your local store is ${storePath}.`,
    'Each scan adds usage history and Codex scans add Codex quota history; no scheduler is installed, and `aiplanaudit statusline install`, unavailable on native Windows, adds Claude quota history (rate-limit percentages and reset times only). With no run and no statusline for longer than the clean-up window set by a vendor, history for that window is lost.',
  ];
}

// What a switch that is set has turned off, since the notice says that both are on by default.
function switchLines(environment: NodeJS.ProcessEnv = process.env): string[] {
  const telemetryOff = environmentOptOut(environment) !== null;
  const checksOff = updateCheckOptOut(environment) !== null;
  if (telemetryOff && checksOff) return ['Your environment variable settings have turned telemetry off until you remove the relevant variable and run aiplanaudit telemetry on. Update checks are off only while the environment variable that disables them is set.'];
  if (telemetryOff) return ['Your environment variable has turned telemetry off, and it stays off after you remove the variable. Run aiplanaudit telemetry on after removing the variable to turn it back on.'];
  return checksOff ? ['Your environment variable turns update checks off only while it is set.'] : [];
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
  for (const line of [...noticeLines(storePath), ...switchLines()]) process.stderr.write(`${line}\n`);
}
