import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathForPlatform, type SupportedPlatform } from '../../engine/src/platform/paths.js';
import { cursorLocationTable } from '../../engine/src/readers/cursor/detect.js';

const fixtureHome = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', '3.30.14', 'home');

export interface CursorFixtureLayout {
  root: string;
  home: string;
  tmpdir: string;
  cursorHome: string;
  env: NodeJS.ProcessEnv;
}

function supportedPlatform(): SupportedPlatform {
  return process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux';
}

function assertPathInside(root: string, target: string, platform: SupportedPlatform): void {
  const platformPath = pathForPlatform(platform);
  const relative = platformPath.relative(root, target);
  if (relative.startsWith('..') || platformPath.isAbsolute(relative)) {
    throw new Error('Cursor fixture path escaped its temporary folder');
  }
}

export function cursorFixtureLayout(root: string, platform: SupportedPlatform = supportedPlatform()): CursorFixtureLayout {
  const platformPath = pathForPlatform(platform);
  const scratchRoot = platformPath.resolve(root);
  const home = platformPath.join(scratchRoot, 'home');
  const tmpdir = platformPath.join(scratchRoot, 'tmp');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: platformPath.join(scratchRoot, 'config'),
    APPDATA: platformPath.join(scratchRoot, 'appdata'),
    XDG_DATA_HOME: platformPath.join(scratchRoot, 'data'),
    CLAUDE_CONFIG_DIR: platformPath.join(scratchRoot, 'claude'),
    CODEX_HOME: platformPath.join(scratchRoot, 'codex'),
    AIPLANAUDIT_HOME: platformPath.join(scratchRoot, 'audit'),
  };
  for (const target of [env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME, env.APPDATA]) {
    assertPathInside(scratchRoot, target, platform);
  }
  const cursorHome = cursorLocationTable({ platform, home, tmpdir, env })[0]?.path;
  if (cursorHome === undefined) throw new Error('Cursor location table returned no fixture path');
  assertPathInside(scratchRoot, cursorHome, platform);
  return { root: scratchRoot, home, tmpdir, cursorHome, env };
}

export async function prepareCursorFixture(root: string, options: {
  platform?: SupportedPlatform;
  copyFixture?: boolean;
} = {}): Promise<CursorFixtureLayout> {
  const layout = cursorFixtureLayout(root, options.platform);
  await Promise.all([
    layout.home,
    layout.tmpdir,
    layout.env.XDG_CONFIG_HOME,
    layout.env.APPDATA,
    layout.env.XDG_DATA_HOME,
    layout.env.CLAUDE_CONFIG_DIR,
    layout.env.CODEX_HOME,
    layout.env.AIPLANAUDIT_HOME,
    path.dirname(layout.cursorHome),
  ].map((folder) => mkdir(folder as string, { recursive: true })));
  if (options.copyFixture !== false) await cp(fixtureHome, layout.cursorHome, { recursive: true });
  return layout;
}
