import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const output = process.argv.slice(2).find((argument) => argument !== '--');
if (!output) throw new Error('usage: node scripts/build-four-week-fixture.mjs <store-folder>');
const build = spawnSync(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);
const fixture = path.resolve('packages', 'engine', 'src', 'quota', 'fixtures', 'four-weeks');
const temporary = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-four-weeks-'));
try {
  const claudeHome = path.join(temporary, 'claude');
  const codexHome = path.join(temporary, 'codex');
  await cp(path.join(fixture, 'claude-home'), claudeHome, { recursive: true });
  await cp(path.join(fixture, 'codex-home'), codexHome, { recursive: true });
  const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href);
  const store = await engine.openStore({ storeOverride: path.resolve(output) });
  try {
    const existing = new Set(store.records().map((record) => record.id));
    await engine.scanClaude(store, { HOME: temporary, USERPROFILE: temporary, CLAUDE_CONFIG_DIR: claudeHome }, existing);
    await engine.scanCodex(store, { HOME: temporary, USERPROFILE: temporary, CODEX_HOME: codexHome }, existing);
    const payloads = JSON.parse(await readFile(path.join(fixture, 'statusline-payloads.json'), 'utf8'));
    for (const item of payloads) engine.captureStatusline(store, item.payload, new Date(item.capturedAt));
    const observations = store.quotaObservations().sort((left, right) => {
      const stable = (row) => JSON.stringify(Object.fromEntries(Object.entries(row)
        .filter(([key]) => key !== 'quotaObservationId' && key !== 'machineId')));
      return stable(left).localeCompare(stable(right));
    });
    for (const [index, observation] of observations.entries()) {
      store.database.run('UPDATE quotaObservations SET quotaObservationId = ?, machineId = ? WHERE quotaObservationId = ?',
        [`fixture-observation-${String(index).padStart(4, '0')}`, 'fixture-machine', observation.quotaObservationId]);
    }
    store.database.run('UPDATE records SET machineId = ?', ['fixture-machine']);
    for (const record of store.records()) {
      const sourceFile = createHash('sha256').update(`fixture-source-${record.id}`).digest('hex');
      store.database.run('UPDATE records SET sourceFile = ? WHERE id = ?', [sourceFile, record.id]);
    }
    store.database.run("UPDATE meta SET value = ? WHERE key = 'machineId'", ['fixture-machine']);
  } finally { await store.close(); }
  process.stdout.write(`four-week fixture store: ${path.resolve(output)}\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
