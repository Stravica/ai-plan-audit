import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function withTempFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const base = process.env.RUNNER_TEMP ?? os.tmpdir();
  const folder = await mkdtemp(path.join(base, 'aiplanaudit-test-'));
  try { await run(folder); } finally { await rm(folder, { recursive: true, force: true }); }
}

export function assertSettingsPathInside(root: string, target: string): void {
  const canonicalRoot = realpathSync(path.resolve(root));
  const canonicalParent = realpathSync(path.dirname(path.resolve(target)));
  const relative = path.relative(canonicalRoot, canonicalParent);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('settings test path escaped its temporary folder');
}

export async function withSettingsEnvironment(run: (input: {
  root: string; config: string; home: string; env: NodeJS.ProcessEnv;
}) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const config = path.join(root, 'claude-config');
    const home = path.join(root, 'home');
    await mkdir(config, { recursive: true });
    await mkdir(home, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config };
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    await run({ root, config, home, env });
  });
}
