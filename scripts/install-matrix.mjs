import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? '');
    throw new Error(`${command} exited ${result.status}`);
  }
  return result;
}

export async function inspectInstalledDriver({ command, commandArgs = [], platform, root: providedRoot }) {
  const ownsRoot = providedRoot === undefined;
  const root = providedRoot ?? await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-install-matrix-doctor-'));
  try {
    const folders = {
      audit: path.join(root, 'audit-home'),
      claude: path.join(root, 'claude-home'),
      codex: path.join(root, 'codex-home'),
      config: path.join(root, 'config-home'),
      appData: path.join(root, 'app-data'),
    };
    await Promise.all(Object.values(folders).map((folder) => mkdir(folder, { recursive: true })));
    const doctor = run(command, [...commandArgs, 'doctor', '--json', '--store', folders.audit], {
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        CLAUDE_CONFIG_DIR: folders.claude,
        CODEX_HOME: folders.codex,
        AIPLANAUDIT_HOME: folders.audit,
        XDG_CONFIG_HOME: folders.config,
        APPDATA: folders.appData,
        LOCALAPPDATA: folders.appData,
        DO_NOT_TRACK: '1',
        AIPLANAUDIT_TELEMETRY: 'off',
      },
    });
    const document = JSON.parse(doctor.stdout);
    if (document.schema !== 'aiplanaudit.doctor.v1' || typeof document.store?.driver !== 'string') {
      throw new Error('installed doctor did not report its SQLite driver');
    }
    return `install-matrix platform=${platform} node=${process.version} driver=${document.store.driver}`;
  } finally {
    if (ownsRoot) await rm(root, { recursive: true, force: true });
  }
}

async function main() {
  run(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' });
  const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-install-matrix-'));
  try {
    const pack = run('npm', ['pack', '.', '--pack-destination', root, '--json'], {
      cwd: path.resolve('packages', 'cli'),
      shell: process.platform === 'win32',
    });
    const packed = JSON.parse(pack.stdout);
    const tarballName = packed[0]?.filename;
    if (typeof tarballName !== 'string') throw new Error('npm pack did not return a tarball');
    const tarball = path.join(root, tarballName);
    await readFile(tarball);
    const prefix = path.join(root, 'prefix');
    run('npm', ['install', '--global', '--prefix', prefix, tarball], {
      shell: process.platform === 'win32',
    });
    const command = process.platform === 'win32'
      ? path.join(prefix, 'aiplanaudit.cmd')
      : path.join(prefix, 'bin', 'aiplanaudit');
    const platform = process.env.INSTALL_MATRIX_PLATFORM ?? `${os.platform()}-${os.arch()}`;
    console.log(await inspectInstalledDriver({ command, platform, root: path.join(root, 'doctor') }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
