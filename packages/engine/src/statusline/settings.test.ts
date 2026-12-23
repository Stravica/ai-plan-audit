import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, link, lstat, mkdir, readFile, readdir, readlink, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { assertSettingsPathInside, withSettingsEnvironment, withTempFolder } from '../test-helpers.js';
import { editSettingsText, installStatusline, newSettingsText, removeStatusline, resolveSettingsTarget,
  restoreSettingsText, SettingsError, type SettingsOperationInput } from './settings.js';
import * as settingsModule from './settings.js';
import { installRecordPath, readInstallRecord, type StatuslineInstallRecord } from './index.js';
import { acquireStoreLock } from '../store/lock.js';

const record = (previousStatusLine: string | null, installedStatusLine: string, hookCommand: string): StatuslineInstallRecord => ({
  schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: '', fileExisted: true, previousStatusLine,
  installedStatusLine, afterHash: '', previousCommand: null, hookCommand,
});

test('settings splice preserves CRLF non-ASCII and every byte outside command', async () => {
  await withSettingsEnvironment(async ({ root }) => {
    const original = '{\r\n  "theme": "café",\r\n  "statusLine": {"type":"command","command":"old command","padding":2},\r\n  "tail": true\r\n}';
    const edited = editSettingsText(original, 'aiplanaudit statusline');
    assert.equal(edited.text, original.replace('"old command"', '"aiplanaudit statusline"'));
    const restored = restoreSettingsText(edited.text, record(edited.previousStatusLine, edited.installedStatusLine, 'aiplanaudit statusline'));
    assert.equal(Buffer.compare(Buffer.from(restored), Buffer.from(original)), 0);
    assertSettingsPathInside(root, path.join(root, 'claude-config', 'settings.json'));
  });
});

test('settings insertion and restore preserve compact and multiline documents', async () => {
  await withSettingsEnvironment(async () => {
    for (const original of ['{"theme":"dark"}', '{\n  "theme": "dark"\n}\n']) {
      const edited = editSettingsText(original, 'aiplanaudit statusline');
      assert.equal(JSON.parse(edited.text).statusLine.command, 'aiplanaudit statusline');
      const restored = restoreSettingsText(edited.text, record(null, edited.installedStatusLine, 'aiplanaudit statusline'));
      assert.equal(restored, original);
    }
    assert.equal(JSON.parse(newSettingsText('aiplanaudit statusline').text).statusLine.type, 'command');
  });
});

async function operationInput(root: string, config: string, home: string, env: NodeJS.ProcessEnv): Promise<SettingsOperationInput> {
  const bin = path.join(root, 'bin');
  await mkdir(bin, { recursive: true });
  const executable = path.join(bin, 'aiplanaudit');
  await writeFile(executable, '# synthetic executable\n');
  await chmod(executable, 0o755);
  return { env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH ?? ''}` }, home, platform: process.platform,
    storeOverride: path.join(root, 'store'), yes: true };
}

test('install then remove is byte-identical and keeps file mode', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{\r\n  "theme": "café",\r\n  "statusLine": { "type": "command", "command": "previous", "padding": 4 }\r\n}';
    await writeFile(target, original, { mode: 0o640 });
    const input = await operationInput(root, config, home, env);
    assert.equal((await installStatusline(input)).action, 'installed');
    assert.equal((await lstat(target)).mode & 0o777, 0o640);
    assert.equal((await removeStatusline(input)).action, 'removed');
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('install parses and removes byte-identically when the closing brace follows a value', async () => {
  if (process.platform === 'win32') return;
  for (const original of ['{\n  "theme": "dark"}\n', '{"theme": "dark",\n "model": "x"}\n']) {
    await withSettingsEnvironment(async ({ root, config, home, env }) => {
      const target = path.join(config, 'settings.json');
      assertSettingsPathInside(root, target);
      await writeFile(target, original);
      const input = await operationInput(root, config, home, env);
      assert.equal((await installStatusline(input)).action, 'installed');
      const installed = await readFile(target, 'utf8');
      assert.doesNotThrow(() => JSON.parse(installed));
      assert.equal((await removeStatusline(input)).action, 'removed');
      assert.equal(await readFile(target, 'utf8'), original);
    });
  }
});

test('one store refuses a second settings path and preserves both configurations', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, home, env }) => {
    const configA = path.join(root, 'config-a');
    const configB = path.join(root, 'config-b');
    await Promise.all([mkdir(configA), mkdir(configB)]);
    const targetA = path.join(configA, 'settings.json');
    const targetB = path.join(configB, 'settings.json');
    assertSettingsPathInside(root, targetA);
    assertSettingsPathInside(root, targetB);
    const originalA = '{"statusLine":{"type":"command","command":"first"}}\n';
    const originalB = '{"statusLine":{"type":"command","command":"second"}}\n';
    await Promise.all([writeFile(targetA, originalA), writeFile(targetB, originalB)]);
    const inputA = await operationInput(root, configA, home, { ...env, CLAUDE_CONFIG_DIR: configA });
    const inputB = { ...inputA, env: { ...inputA.env, CLAUDE_CONFIG_DIR: configB } };
    await installStatusline(inputA);
    await assert.rejects(installStatusline(inputB), (error: unknown) => error instanceof SettingsError
      && String(error.kind) === 'installRecordPathConflict' && error.message.includes('--store'));
    assert.equal(await readFile(targetB, 'utf8'), originalB);
    await removeStatusline(inputA);
    assert.equal(await readFile(targetA, 'utf8'), originalA);
    assert.equal(await readFile(targetB, 'utf8'), originalB);
  });
});

test('settings temporary creation never follows a planted predictable symlink', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    const sentinel = path.join(root, 'sentinel');
    const predictable = path.join(config, `.settings.json.aiplanaudit-${process.pid}.tmp`);
    assertSettingsPathInside(root, target);
    assertSettingsPathInside(root, predictable);
    await writeFile(target, '{}\n');
    await writeFile(sentinel, 'sentinel');
    await symlink(sentinel, predictable);
    await installStatusline(await operationInput(root, config, home, env));
    assert.equal(await readFile(sentinel, 'utf8'), 'sentinel');
    assert.equal((await lstat(target)).isFile(), true);
    assert.equal((await lstat(target)).isSymbolicLink(), false);
  });
});

test('settings write keeps an external edit made after the temporary write', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    await writeFile(target, '{"theme":"before"}\n');
    const input = await operationInput(root, config, home, env);
    input.writeHooks = { afterStep: async (step) => {
      if (step === 'settingsTemporaryWritten') await writeFile(target, '{"theme":"external"}\n');
    } };
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'settingsChanged');
    assert.equal(await readFile(target, 'utf8'), '{"theme":"external"}\n');
  });
});

test('hard-linked settings are refused without changing either link', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    const second = path.join(root, 'settings-second-link.json');
    assertSettingsPathInside(root, target);
    assertSettingsPathInside(root, second);
    const original = '{"theme":"linked"}\n';
    await writeFile(target, original);
    await link(target, second);
    await assert.rejects(installStatusline(await operationInput(root, config, home, env)), (error: unknown) => error instanceof SettingsError
      && String(error.kind) === 'settingsHardlink');
    assert.equal(await readFile(target, 'utf8'), original);
    assert.equal(await readFile(second, 'utf8'), original);
  });
});

test('concurrent installs serialize to one install and one no-op', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"theme":"dark"}\n';
    await writeFile(target, original);
    const first = await operationInput(root, config, home, env);
    const second = await operationInput(root, config, home, env);
    const [firstResult, secondResult] = await Promise.all([installStatusline(first), installStatusline(second)]);
    assert.deepEqual([firstResult.action, secondResult.action].sort(), ['installed', 'nothing']);
    assert.equal((await readInstallRecord(first.storeOverride))?.afterHash,
      createHash('sha256').update(await readFile(target, 'utf8')).digest('hex'));
    await removeStatusline(first);
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('durable settings write orders write sync reread rename and folder sync', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    await writeFile(target, '{}\n');
    const input = await operationInput(root, config, home, env);
    const steps: string[] = [];
    input.writeHooks = { afterStep: (step) => { steps.push(String(step)); } };
    await installStatusline(input);
    const required = new Set(['settingsAttributesCopied', 'settingsTemporaryWritten', 'settingsTemporarySynced', 'settingsCompared',
      'settingsRenamed', 'settingsFolderSynced']);
    const settingsSteps = steps.filter((step) => required.has(step));
    assert.deepEqual(settingsSteps, ['settingsAttributesCopied', 'settingsTemporaryWritten', 'settingsTemporarySynced', 'settingsCompared',
      'settingsRenamed', 'settingsFolderSynced']);
  });
});

test('pending install and remove recover after every injected write-step crash', async () => {
  if (process.platform === 'win32') return;
  const installCrashSteps = ['recordFolderCreated', 'recordTemporaryWritten', 'recordTemporarySynced', 'recordRenamed',
    'recordFolderSynced', 'settingsAttributesCopied', 'settingsTemporaryWritten', 'settingsTemporaryModeSet', 'settingsTemporarySynced',
    'settingsCompared', 'settingsRenamed', 'settingsFolderSynced'] as const;
  for (const crashStep of installCrashSteps) {
    await withSettingsEnvironment(async ({ root, config, home, env }) => {
      const target = path.join(config, 'settings.json');
      assertSettingsPathInside(root, target);
      await writeFile(target, '{}\n');
      const input = await operationInput(root, config, home, env);
      input.writeHooks = { afterStep: (step) => { if (step === crashStep) throw new Error(`crash at ${step}`); } };
      await assert.rejects(installStatusline(input));
      assert.doesNotThrow(() => JSON.parse(readFileSync(target, 'utf8')), `settings.json is whole after a crash at ${crashStep}`);
      delete input.writeHooks;
      await installStatusline(input);
      assert.equal((await readInstallRecord(input.storeOverride) as (StatuslineInstallRecord & { state?: string }) | undefined)?.state, 'committed');
    });
  }
  const removeCrashSteps = ['recordFolderCreated', 'recordTemporaryWritten', 'recordTemporarySynced', 'recordRenamed',
    'recordFolderSynced', 'settingsAttributesCopied', 'settingsTemporaryWritten', 'settingsTemporaryModeSet', 'settingsTemporarySynced',
    'settingsCompared', 'settingsRenamed', 'settingsFolderSynced', 'recordUnlinked'] as const;
  for (const crashStep of removeCrashSteps) {
    await withSettingsEnvironment(async ({ root, config, home, env }) => {
      const target = path.join(config, 'settings.json');
      assertSettingsPathInside(root, target);
      const original = '{"theme":"restore"}\n';
      await writeFile(target, original);
      const input = await operationInput(root, config, home, env);
      await installStatusline(input);
      input.writeHooks = { afterStep: (step) => { if (step === crashStep) throw new Error(`crash at ${step}`); } };
      await assert.rejects(removeStatusline(input));
      assert.doesNotThrow(() => JSON.parse(readFileSync(target, 'utf8')), `settings.json is whole after a crash at ${crashStep}`);
      delete input.writeHooks;
      await removeStatusline(input);
      assert.equal(await readFile(target, 'utf8'), original);
      assert.equal(await readInstallRecord(input.storeOverride), undefined);
    });
  }
});

test('empty multiline settings round trip byte-identically', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{\n}\n';
    await writeFile(target, original);
    const input = await operationInput(root, config, home, env);
    await installStatusline(input);
    await removeStatusline(input);
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('config folder symlink chain inside home round trips the resolved target and record path', async () => {
  await withTempFolder(async (root) => {
    const home = path.join(root, 'home');
    const managed = path.join(home, 'dotfiles', 'claude');
    const chain = path.join(home, 'managed-claude');
    const config = path.join(home, 'config-link');
    await mkdir(managed, { recursive: true });
    if (process.platform === 'win32') {
      const input = await operationInput(root, managed, home, { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: managed });
      await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'nativeWindows');
      return;
    }
    await symlink(managed, chain);
    await symlink(chain, config);
    const linkedTarget = path.join(config, 'settings.json');
    const resolvedTarget = path.join(await realpath(managed), 'settings.json');
    assertSettingsPathInside(root, linkedTarget);
    const original = '{"theme":"managed"}\n';
    await writeFile(resolvedTarget, original);
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config };
    const input = await operationInput(root, config, home, env);
    const installed = await installStatusline(input);
    assert.equal(installed.path, resolvedTarget);
    const saved = await readInstallRecord(input.storeOverride);
    assert.equal(saved?.settingsPathHash, createHash('sha256').update(resolvedTarget).digest('hex'));
    assert.equal((JSON.parse(await readFile(resolvedTarget, 'utf8')) as { statusLine: { command: string } }).statusLine.command,
      saved?.hookCommand);
    assert.equal((await removeStatusline(input)).path, resolvedTarget);
    assert.equal(await readFile(resolvedTarget, 'utf8'), original);
  });
});

test('config folder symlink may resolve to the home folder itself', async () => {
  await withTempFolder(async (root) => {
    const home = path.join(root, 'home');
    const config = path.join(root, 'home-link');
    await mkdir(home);
    if (process.platform === 'win32') {
      const input = await operationInput(root, home, home, { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home });
      await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'nativeWindows');
      return;
    }
    await symlink(home, config);
    const target = path.join(home, 'settings.json');
    const original = '{}\n';
    await writeFile(target, original);
    const input = await operationInput(root, config, home,
      { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config });
    assert.equal((await installStatusline(input)).path, target);
    await removeStatusline(input);
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('unsafe config folder symlinks are refused untouched without store files', async () => {
  await withTempFolder(async (root) => {
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside');
    await Promise.all([mkdir(home), mkdir(outside)]);
    if (process.platform === 'win32') {
      const input = await operationInput(root, home, home, { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home });
      await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'nativeWindows');
      return;
    }
    const cases = [
      { name: 'file', destination: path.join(home, 'not-a-folder'), prepare: () => writeFile(path.join(home, 'not-a-folder'), 'not a folder') },
      { name: 'outside-home', destination: outside, prepare: () => writeFile(path.join(outside, 'settings.json'), '{"theme":"outside"}\n') },
      { name: 'dangling', destination: path.join(home, 'missing'), prepare: async () => undefined },
    ];
    for (const item of cases) {
      await item.prepare();
      const config = path.join(home, `${item.name}-link`);
      const store = path.join(root, `store-${item.name}`);
      await symlink(item.destination, config);
      const before = item.name === 'outside-home' ? await readFile(path.join(outside, 'settings.json')) : undefined;
      const input = await operationInput(root, config, home,
        { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config });
      input.storeOverride = store;
      await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError
        && error.kind === 'configFolderSymlink');
      if (before) assert.deepEqual(await readFile(path.join(outside, 'settings.json')), before);
      assert.deepEqual(await readdir(store).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? [] : Promise.reject(error)), []);
    }
  });
});

test('an ancestor config link outside the home is refused without side effects', async () => {
  if (process.platform === 'win32') return;
  await withTempFolder(async (root) => {
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside', 'claude');
    const bridge = path.join(home, 'bridge');
    const config = path.join(bridge, 'claude');
    const target = path.join(outside, 'settings.json');
    await Promise.all([mkdir(home, { recursive: true }), mkdir(outside, { recursive: true })]);
    await symlink(path.dirname(outside), bridge);
    assertSettingsPathInside(root, target);
    const original = '{"theme":"outside"}\n';
    await writeFile(target, original);
    const input = await operationInput(root, config, home,
      { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config });
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError
      && error.kind === 'configFolderSymlink');
    assert.equal(await readFile(target, 'utf8'), original);
    assert.deepEqual(await readdir(path.dirname(input.storeOverride!)).catch(() => []), ['bin', 'home', 'outside']);
    assert.deepEqual((await readdir(outside)).sort(), ['settings.json']);
  });
});

test('remove restores the recorded target after a safe config link is retargeted or removed', async () => {
  if (process.platform === 'win32') return;
  for (const change of ['retargeted', 'removed'] as const) {
    await withTempFolder(async (root) => {
      const home = path.join(root, 'home');
      const first = path.join(home, 'first');
      const second = path.join(home, 'second');
      const config = path.join(home, 'config-link');
      const firstTarget = path.join(first, 'settings.json');
      const secondTarget = path.join(second, 'settings.json');
      await Promise.all([mkdir(first, { recursive: true }), mkdir(second, { recursive: true })]);
      await symlink(first, config);
      assertSettingsPathInside(root, firstTarget);
      assertSettingsPathInside(root, secondTarget);
      const original = '{"theme":"first"}\n';
      const untouched = '{"theme":"second"}\n';
      await Promise.all([writeFile(firstTarget, original), writeFile(secondTarget, untouched)]);
      const input = await operationInput(root, config, home,
        { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config });
      await installStatusline(input);
      await import('node:fs/promises').then(({ unlink }) => unlink(config));
      if (change === 'retargeted') await symlink(second, config);
      assert.equal((await removeStatusline(input)).path, firstTarget);
      assert.equal(await readFile(firstTarget, 'utf8'), original);
      assert.equal(await readFile(secondTarget, 'utf8'), untouched);
    });
  }
});

test('remove does not delete an install-created file changed after its pending record is synced', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const input = await operationInput(root, config, home, env);
    await installStatusline(input);
    let changed = false;
    input.writeHooks = { afterStep: async (step, file) => {
      if (!changed && step === 'recordFolderSynced' && file === path.dirname(installRecordPath(input.storeOverride))) {
        const saved = await readInstallRecord(input.storeOverride);
        if (saved?.operation === 'remove') {
          changed = true;
          await writeFile(target, '{"theme":"user-edit"}\n');
        }
      }
    } };
    await assert.rejects(removeStatusline(input), (error: unknown) => error instanceof SettingsError
      && error.kind === 'settingsChanged' && error.exitCode === 3);
    assert.equal(await readFile(target, 'utf8'), '{"theme":"user-edit"}\n');
    assert.equal((await readInstallRecord(input.storeOverride))?.state, 'committed');
    delete input.writeHooks;
    await assert.rejects(removeStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'hookChanged');
  });
});

test('config folder symlink ownership requires the home owner', () => {
  const ownerMatches = (settingsModule as unknown as { configFolderOwnerMatches?: (homeUid: number, folderUid: number) => boolean })
    .configFolderOwnerMatches;
  assert.equal(typeof ownerMatches, 'function');
  assert.equal(ownerMatches?.(1000, 1000), true);
  assert.equal(ownerMatches?.(1000, 1001), false);
});

test('settings path guard rejects an escape through a folder symlink', async () => {
  if (process.platform === 'win32') return;
  await withTempFolder(async (root) => {
    const caseRoot = path.join(root, 'case');
    const external = path.join(root, 'external');
    await Promise.all([mkdir(caseRoot), mkdir(external)]);
    const linked = path.join(caseRoot, 'linked');
    await symlink(external, linked);
    assert.throws(() => assertSettingsPathInside(caseRoot, path.join(linked, 'settings.json')), /escaped/);
  });
});

test('install creates a private data folder and private replacement records', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"statusLine":{"type":"command","command":"private"}}\n';
    await writeFile(target, original);
    const input = await operationInput(root, config, home, env);
    if (process.platform === 'win32') {
      await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'nativeWindows');
      return;
    }
    const previousUmask = process.umask(0o022);
    try { await installStatusline(input); } finally { process.umask(previousUmask); }
    const recordFile = installRecordPath(input.storeOverride);
    assert.equal((await lstat(path.dirname(recordFile))).mode & 0o077, 0);
    assert.equal((await lstat(recordFile)).mode & 0o077, 0);
    await removeStatusline(input);
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('ownership preservation refusal leaves settings unchanged', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"theme":"owned"}\n';
    await writeFile(target, original);
    const input = await operationInput(root, config, home, env);
    input.writeHooks = { setOwnership: async () => { throw new Error('ownership refused'); } };
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'settingsOwnership');
    assert.equal(await readFile(target, 'utf8'), original);
    assert.equal(await readInstallRecord(input.storeOverride), undefined);
    delete input.writeHooks;
    assert.equal((await installStatusline(input)).action, 'installed');
  });
});

test('remove refusal before replacement restores the committed install record', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    await writeFile(target, '{"theme":"before"}\n');
    const input = await operationInput(root, config, home, env);
    await installStatusline(input);
    const committed = await readInstallRecord(input.storeOverride);
    input.writeHooks = { afterStep: async (step) => {
      if (step === 'settingsTemporaryWritten') await writeFile(target, '{"theme":"changed","statusLine":{"type":"command","command":"other"}}\n');
    } };
    await assert.rejects(removeStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'settingsChanged');
    assert.deepEqual(await readInstallRecord(input.storeOverride), committed);
  });
});

test('old install records without state are treated as committed and restore exactly', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"statusLine":{"type":"command","command":"old"}}\n';
    await writeFile(target, original);
    const input = await operationInput(root, config, home, env);
    await installStatusline(input);
    const recordFile = installRecordPath(input.storeOverride);
    const oldShape = JSON.parse(await readFile(recordFile, 'utf8')) as Record<string, unknown>;
    delete oldShape.state;
    delete oldShape.operation;
    delete oldShape.beforeHash;
    await writeFile(recordFile, JSON.stringify(oldShape), { mode: 0o600 });
    await removeStatusline(input);
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('remove keeps keys added after install and deletes a file created by install', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    await writeFile(target, '{\n  "theme": "dark"\n}\n');
    const input = await operationInput(root, config, home, env);
    await installStatusline(input);
    const changed = (await readFile(target, 'utf8')).replace('\n}', ',\n  "addedLater": true\n}');
    await writeFile(target, changed);
    await removeStatusline(input);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { theme: 'dark', addedLater: true });
  });
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const input = await operationInput(root, config, home, env);
    await installStatusline(input);
    await removeStatusline(input);
    await assert.rejects(readFile(target), { code: 'ENOENT' });
  });
});

test('resolver and settings refusals are explicit and write nothing', async () => {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    assert.throws(() => resolveSettingsTarget({ env: { CLAUDE_CONFIG_DIR: ['one', 'two'].join(path.delimiter) }, home, platform: process.platform }),
      (error: unknown) => error instanceof SettingsError && error.kind === 'multipleConfigDirs');
    if (process.platform === 'win32') return;
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const input = await operationInput(root, config, home, env);
    await writeFile(target, '{broken');
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'invalidJson');
    await writeFile(target, '{"statusLine":{"type":"other","command":"x"}}');
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'invalidStatusLine');
    await writeFile(path.join(root, 'linked-target'), '{}');
    await writeFile(target, '{}');
    await unlink(target);
    await symlink(path.join(root, 'linked-target'), target);
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'settingsSymlink');
    assert.equal(await readlink(target), path.join(root, 'linked-target'));
    assert.equal(await readFile(path.join(root, 'linked-target'), 'utf8'), '{}');
    await unlink(target);
    await symlink(path.join(home, 'missing-settings.json'), target);
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'settingsSymlink');
    await assert.rejects(lstat(path.join(home, 'missing-settings.json')), { code: 'ENOENT' });
  });
});


type AttributeTools = { set: (file: string) => void; check: (file: string) => string | null; label: string };

function run(command: string, args: string[]): { ok: boolean; stdout: string; detail: string } {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  const detail = result.error ? result.error.message : `${command} exited ${result.status}: ${(result.stderr ?? '').trim()}`;
  return { ok: !result.error && result.status === 0, stdout: result.stdout ?? '', detail };
}

function linuxXattrTools(): AttributeTools | string {
  const name = 'user.aiplanaudit.test';
  if (run('setfattr', ['--version']).ok && run('getfattr', ['--version']).ok) {
    return { label: 'setfattr/getfattr', set: (file) => { const r = run('setfattr', ['-n', name, '-v', 'keep', file]); if (!r.ok) throw new Error(r.detail); },
      check: (file) => { const r = run('getfattr', ['--only-values', '-n', name, file]); return r.ok ? r.stdout : null; } };
  }
  if (run('python3', ['--version']).ok) {
    return { label: 'python3 os.setxattr', set: (file) => {
      const r = run('python3', ['-c', 'import os,sys; os.setxattr(sys.argv[1], sys.argv[2], b"keep")', file, name]); if (!r.ok) throw new Error(r.detail);
    }, check: (file) => {
      const r = run('python3', ['-c', 'import os,sys; sys.stdout.write(os.getxattr(sys.argv[1], sys.argv[2]).decode())', file, name]); return r.ok ? r.stdout : null;
    } };
  }
  return 'neither setfattr/getfattr nor python3 is installed';
}

function linuxAclTools(): AttributeTools | string {
  if (!run('setfacl', ['--version']).ok || !run('getfacl', ['--version']).ok) return 'setfacl/getfacl is not installed';
  const entry = `user:${process.getuid?.() ?? 0}:r--`;
  return { label: 'setfacl/getfacl', set: (file) => { const r = run('setfacl', ['-m', entry, file]); if (!r.ok) throw new Error(r.detail); },
    check: (file) => { const r = run('getfacl', ['-c', '-n', file]); return r.ok && r.stdout.split('\n').includes(entry) ? entry : null; } };
}

function macXattrTools(): AttributeTools {
  return { label: 'xattr', set: (file) => { const r = run('/usr/bin/xattr', ['-w', 'com.aiplanaudit.test', 'keep', file]); if (!r.ok) throw new Error(r.detail); },
    check: (file) => { const r = run('/usr/bin/xattr', ['-p', 'com.aiplanaudit.test', file]); return r.ok ? r.stdout.trim() : null; } };
}

function macAclTools(): AttributeTools {
  return { label: 'chmod +a / ls -le', set: (file) => { const r = run('/bin/chmod', ['+a', 'group:everyone allow read', file]); if (!r.ok) throw new Error(r.detail); },
    check: (file) => { const r = run('/bin/ls', ['-le', file]); return r.ok && /group:everyone allow read/.test(r.stdout) ? 'group:everyone allow read' : null; } };
}

async function attributeRoundTrip(tools: AttributeTools, expected: string,
  skip: (reason: string) => void, linked = false): Promise<void> {
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    const real = linked ? path.join(home, 'dotfiles', 'settings.json') : target;
    const original = '{\n  "theme": "dark"\n}\n';
    if (linked) { await chmod(home, 0o755); await mkdir(path.dirname(real), { recursive: true, mode: 0o755 }); await chmod(path.dirname(real), 0o755); await symlink(real, target); }
    assertSettingsPathInside(root, target);
    assertSettingsPathInside(root, real);
    await writeFile(real, original, { mode: 0o640 });
    await chmod(real, 0o640);
    try { tools.set(real); } catch (error) { skip(`${tools.label} cannot set an attribute under ${root}: ${(error as Error).message}`); return; }
    assert.equal(tools.check(real), expected, 'attribute present before install');
    const input = await operationInput(root, config, home, env);
    assert.equal((await installStatusline(input)).action, 'installed');
    assert.match(await readFile(real, 'utf8'), /"statusLine"/);
    assert.equal(tools.check(real), expected, `${tools.label}: attribute kept after install`);
    assert.equal((await lstat(real)).mode & 0o7777, 0o640, 'mode kept after install');
    if (linked) assert.equal(await readlink(target), real, 'link unchanged after install');
    assert.equal((await removeStatusline(input)).action, 'removed');
    assert.equal(await readFile(real, 'utf8'), original);
    assert.equal(tools.check(real), expected, `${tools.label}: attribute kept after remove`);
    assert.equal((await lstat(real)).mode & 0o7777, 0o640, 'mode kept after remove');
    if (linked) assert.equal(await readlink(target), real, 'link unchanged after remove');
  });
}

function skipped(t: { skip: (message?: string) => void }): (reason: string) => void {
  return (reason) => { console.log(`# settings attribute test skipped: ${reason}`); t.skip(reason); };
}

test('linux install and remove keep the settings mode and extended attributes', async (t) => {
  if (process.platform !== 'linux') { skipped(t)(`runs on linux only, this is ${process.platform}`); return; }
  const tools = linuxXattrTools();
  if (typeof tools === 'string') { skipped(t)(tools); return; }
  await attributeRoundTrip(tools, 'keep', skipped(t));
});

test('linux install and remove keep a settings access-control entry', async (t) => {
  if (process.platform !== 'linux') { skipped(t)(`runs on linux only, this is ${process.platform}`); return; }
  const tools = linuxAclTools();
  if (typeof tools === 'string') { skipped(t)(tools); return; }
  await attributeRoundTrip(tools, `user:${process.getuid?.() ?? 0}:r--`, skipped(t));
});

test('macos install and remove keep the settings mode, extended attributes and ACL', async (t) => {
  if (process.platform !== 'darwin') { skipped(t)(`runs on macOS only, this is ${process.platform}`); return; }
  await attributeRoundTrip(macXattrTools(), 'keep', skipped(t));
  await attributeRoundTrip(macAclTools(), 'group:everyone allow read', skipped(t));
});

test('a settings link inside the home is written through and left unchanged', async (t) => {
  if (process.platform === 'win32') { skipped(t)('native Windows statusline editing is refused before any read'); return; }
  const tools = process.platform === 'darwin' ? macXattrTools() : linuxXattrTools();
  if (typeof tools === 'string') {
    await attributeRoundTrip({ label: 'none', set: () => undefined, check: () => 'none' }, 'none', skipped(t), true);
    return;
  }
  await attributeRoundTrip(tools, 'keep', skipped(t), true);
});

test('a settings link to a hard-linked file is refused untouched', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    const input = await operationInput(root, config, home, env);
    await chmod(home, 0o755);
    const inside = path.join(home, 'settings-real.json');
    const second = path.join(home, 'settings-second.json');
    await writeFile(inside, '{}\n');
    await link(inside, second);
    await symlink(inside, target);
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError && error.kind === 'settingsHardlink');
    assert.equal(await readFile(inside, 'utf8'), '{}\n');
    assert.equal(await readlink(target), inside);
    assert.equal(await readInstallRecord(input.storeOverride), undefined);
  });
});

test('an attribute copy that fails refuses the edit and writes nothing', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"theme":"attributes"}\n';
    await writeFile(target, original);
    const before = await lstat(target);
    const input = await operationInput(root, config, home, env);
    input.writeHooks = { copyAttributes: async () => { throw new Error('attributes refused'); } } as unknown as NonNullable<SettingsOperationInput['writeHooks']>;
    await assert.rejects(installStatusline(input), (error: unknown) => error instanceof SettingsError
      && String(error.kind) === 'settingsAttributes' && error.exitCode === 3);
    assert.equal(await readFile(target, 'utf8'), original);
    assert.equal((await lstat(target)).ino, before.ino);
    assert.equal(await readInstallRecord(input.storeOverride), undefined);
    assert.deepEqual((await readdir(config)).sort(), ['settings.json']);
  });
});

type CopyToolHooks = { copyTool?: { candidates?: string[]; timeoutMs?: number }; afterStep?: (step: string, file: string) => void | Promise<void> };

const withHooks = (input: SettingsOperationInput, hooks: CopyToolHooks): SettingsOperationInput =>
  ({ ...input, writeHooks: hooks as unknown as NonNullable<SettingsOperationInput['writeHooks']> });

// A stand-in cp, reached only through the internal copyTool seam (and, for the red runs at f973a72, bound over the
// system cp in a bwrap sandbox).
async function standInCopy(root: string, name: string, script: string): Promise<string> {
  const folder = path.join(root, `cp-${name}`);
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, 'cp');
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
  return file;
}

const gnuHelp = 'if [ "$1" = "--help" ]; then echo "--attributes-only --preserve[=ATTR_LIST] --no-dereference"; exit 0; fi';
const busyboxShaped = [
  'if [ "$1" = "--help" ]; then echo "BusyBox v1.37.0 multi-call binary." >&2; echo "Usage: cp [-arPLHpfinlsTu] SOURCE DEST" >&2; exit 0; fi',
  'echo "cp: unrecognized option \'$1\'" >&2; echo "BusyBox v1.37.0 multi-call binary." >&2; exit 1',
].join('\n');

// No usable cp, as each platform can meet it. Linux probes the help, so there it is a busybox-shaped cp (a help without
// the options). macOS runs its fixed /bin/cp (on the sealed system volume) with -p and no probe, so a cp there that
// rejects -p is a usable cp failing on the file, which the next test proves is refused; macOS meets no usable cp only
// as no executable cp at the fixed path, here a file that is not executable.
async function unusableCopy(root: string): Promise<string> {
  if (process.platform !== 'darwin') return standInCopy(root, 'busybox', busyboxShaped);
  const file = await standInCopy(root, 'not-executable', 'exit 0');
  await chmod(file, 0o644);
  return file;
}

const settingsKind = (kind: string) => (error: unknown): boolean => error instanceof SettingsError && error.kind === kind;

// The time limit is let pass only once the stand-in has said that it runs, so the test measures the tool and not how fast
// this machine starts a program.
test('an attribute copy that never returns is stopped after its time limit and the edit refused', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"theme":"hang"}\n';
    await writeFile(target, original);
    const before = await lstat(target);
    const pidFile = path.join(root, 'hung-cp.pid');
    const cp = await standInCopy(root, 'hang', `${gnuHelp}\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 3600`);
    const input = withHooks(await operationInput(root, config, home, env), { copyTool: { candidates: [cp], timeoutMs: 500 } });
    const wait = setTimeout;
    const pause = (): Promise<void> => new Promise((resolve) => { wait(resolve, 20); });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let ended = false;
    const install = installStatusline(input).finally(() => { ended = true; });
    install.catch(() => undefined);
    const hungPid = async (): Promise<number> => Number(await readFile(pidFile, 'utf8').catch(() => ''));
    while (!ended && !(await hungPid() > 0)) await pause();
    t.mock.timers.tick(499);
    await pause();
    assert.equal(ended, false, 'the edit waits for the copy until the time limit');
    const passed = Date.now();
    t.mock.timers.tick(1);
    await assert.rejects(install, (error: unknown) => settingsKind('settingsAttributes')(error)
      && (error as SettingsError).exitCode === 3 && /did not finish within/.test((error as Error).message));
    assert.ok(Date.now() - passed < 10_000, 'refused soon after the time limit');
    t.mock.timers.reset();
    assert.equal(await readFile(target, 'utf8'), original);
    assert.equal((await lstat(target)).ino, before.ino);
    assert.equal(await readInstallRecord(input.storeOverride), undefined);
    assert.deepEqual((await readdir(config)).sort(), ['settings.json']);
    const release = await acquireStoreLock(path.dirname(installRecordPath(input.storeOverride)), 200);
    await release();
    const pid = await hungPid();
    const gone = (): boolean => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; } };
    for (const until = Date.now() + 10_000; !gone() && Date.now() < until;) await pause();
    assert.ok(gone(), 'the hung copy was killed');
  });
});

test('without a cp that can carry attributes, install and remove proceed and say the attributes cannot be kept', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{\n  "theme": "busybox"\n}\n';
    await writeFile(target, original, { mode: 0o640 });
    await chmod(target, 0o640);
    const plain = await operationInput(root, config, home, env);
    const unusable = withHooks(plain, { copyTool: { candidates: [await unusableCopy(root)] } });
    const installed = await installStatusline(unusable);
    assert.equal(installed.action, 'installed');
    assert.equal((installed as { attributesNotKept?: boolean }).attributesNotKept, true);
    assert.equal((await lstat(target)).mode & 0o7777, 0o640);
    const removed = await removeStatusline(unusable);
    assert.equal(removed.action, 'removed');
    assert.equal((removed as { attributesNotKept?: boolean }).attributesNotKept, true);
    assert.equal(await readFile(target, 'utf8'), original);
    // An install made with a usable cp can still be undone where none is usable.
    assert.equal((await installStatusline(plain)).action, 'installed');
    assert.equal((await removeStatusline(unusable)).action, 'removed');
    assert.equal(await readFile(target, 'utf8'), original);
    assert.equal(await readInstallRecord(plain.storeOverride), undefined);
    // No cp at the fixed paths at all: the same rule.
    const none = withHooks(plain, { copyTool: { candidates: [path.join(root, 'missing', 'cp')] } });
    const missing = await installStatusline(none);
    assert.equal((missing as { attributesNotKept?: boolean }).attributesNotKept, true);
    assert.equal((await removeStatusline(none)).action, 'removed');
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('a usable cp that fails on the settings file still refuses, with its own error', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"theme":"refused"}\n';
    await writeFile(target, original);
    const cp = await standInCopy(root, 'fails', `${gnuHelp}\necho "cp: setting attributes for 'x': Operation not supported" >&2\necho "second line" >&2\nexit 1`);
    const input = withHooks(await operationInput(root, config, home, env), { copyTool: { candidates: [cp] } });
    await assert.rejects(installStatusline(input), (error: unknown) => settingsKind('settingsAttributes')(error)
      && (error as Error).message === "cannot preserve settings.json extended attributes or access-control entries. Nothing was written (cp: setting attributes for 'x': Operation not supported)");
    assert.equal(await readFile(target, 'utf8'), original);
    assert.equal(await readInstallRecord(input.storeOverride), undefined);
    assert.deepEqual((await readdir(config)).sort(), ['settings.json']);
    assert.equal((await installStatusline(await operationInput(root, config, home, env))).action, 'installed');
    const installed = await readFile(target, 'utf8');
    await assert.rejects(removeStatusline(input), settingsKind('settingsAttributes'));
    assert.equal(await readFile(target, 'utf8'), installed);
    assert.equal((await readInstallRecord(input.storeOverride))?.state, 'committed');
  });
});

test('a cp put first on PATH is never used for the attribute copy', async () => {
  if (process.platform !== 'linux') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    const original = '{"theme":"path"}\n';
    await writeFile(target, original);
    const ran = path.join(root, 'path-cp-ran');
    const pathCp = await standInCopy(root, 'path', `touch ${JSON.stringify(ran)}\nexit 0`);
    const input = await operationInput(root, config, home, env);
    const hooked = withHooks({ ...input, env: { ...input.env, PATH: `${path.dirname(pathCp)}${path.delimiter}${input.env.PATH ?? ''}` } },
      { copyTool: { candidates: [path.join(root, 'missing', 'usr-bin-cp'), path.join(root, 'missing', 'bin-cp')] } });
    const previousPath = process.env.PATH;
    process.env.PATH = hooked.env.PATH;
    try {
      assert.equal((await installStatusline(hooked)).action, 'installed');
      assert.equal((await removeStatusline(hooked)).action, 'removed');
    } finally { process.env.PATH = previousPath; }
    await assert.rejects(lstat(ran), { code: 'ENOENT' });
    assert.equal(await readFile(target, 'utf8'), original);
  });
});

test('a link retargeted outside the home mid-edit reports the change and restores the pending record', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    await chmod(home, 0o755);
    const target = path.join(config, 'settings.json');
    const real = path.join(home, 'settings-real.json');
    const outside = path.join(root, 'outside.json');
    await writeFile(real, '{"theme":"inside"}\n');
    await writeFile(outside, '{"theme":"outside"}\n');
    await symlink(real, target);
    const input = withHooks(await operationInput(root, config, home, env), { afterStep: async (step) => {
      if (step === 'settingsTemporarySynced') { await unlink(target); await symlink(outside, target); }
    } });
    await assert.rejects(installStatusline(input), settingsKind('settingsChanged'));
    assert.equal(await readFile(real, 'utf8'), '{"theme":"inside"}\n');
    assert.equal(await readFile(outside, 'utf8'), '{"theme":"outside"}\n');
    assert.equal(await readInstallRecord(input.storeOverride), undefined);
  });
});

test('a full disk during remove restores the committed record and reports the disk error', async () => {
  if (process.platform === 'win32') return;
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    const target = path.join(config, 'settings.json');
    assertSettingsPathInside(root, target);
    await writeFile(target, '{"theme":"full"}\n');
    const plain = await operationInput(root, config, home, env);
    assert.equal((await installStatusline(plain)).action, 'installed');
    const installed = await readFile(target, 'utf8');
    const full = withHooks(plain, { afterStep: (step) => {
      if (step === 'settingsTemporaryWritten') throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    } });
    await assert.rejects(removeStatusline(full), { code: 'ENOSPC' });
    assert.equal(await readFile(target, 'utf8'), installed);
    const after = await readInstallRecord(plain.storeOverride);
    assert.equal(after?.state, 'committed');
    assert.equal(after?.operation ?? 'install', 'install');
    assert.deepEqual((await readdir(config)).sort(), ['settings.json']);
  });
});

test('a settings link into a folder other users can write is refused untouched', async () => {
  if (process.platform === 'win32') return;
  for (const mode of [0o777, 0o1777, 0o775]) {
    await withSettingsEnvironment(async ({ root, config, home, env }) => {
      await chmod(home, 0o755);
      const target = path.join(config, 'settings.json');
      const folder = path.join(home, 'shared');
      const real = path.join(folder, 'settings.json');
      await mkdir(folder);
      await chmod(folder, mode);
      await writeFile(real, '{"theme":"shared"}\n');
      await symlink(real, target);
      const input = await operationInput(root, config, home, env);
      await assert.rejects(installStatusline(input), settingsKind('settingsSymlink'), `folder mode ${mode.toString(8)}`);
      await assert.rejects(installStatusline(input), { message: 'settings.json is a symbolic link. A folder on the path from its target to your home folder permits group or other write access. Edit settings.json manually' });
      assert.equal(await readFile(real, 'utf8'), '{"theme":"shared"}\n');
      assert.equal(await readlink(target), real);
      assert.equal(await readInstallRecord(input.storeOverride), undefined);
      assert.deepEqual((await readdir(folder)).sort(), ['settings.json']);
    });
  }
  await withSettingsEnvironment(async ({ root, config, home, env }) => {
    await chmod(home, 0o777);
    const target = path.join(config, 'settings.json');
    const folder = path.join(home, 'private');
    const real = path.join(folder, 'settings.json');
    await mkdir(folder);
    await chmod(folder, 0o755);
    await writeFile(real, '{}\n');
    await symlink(real, target);
    await assert.rejects(installStatusline(await operationInput(root, config, home, env)), settingsKind('settingsSymlink'), 'world-writable home');
    assert.equal(await readFile(real, 'utf8'), '{}\n');
  });
});
