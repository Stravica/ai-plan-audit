// The numbered issues about what is sent and about the package itself: the token ranges of the daily snapshot, the SQLite
// driver and what doctor says without it, and the fields that the npm page shows.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { atMinute, MADE_UP_MODEL, usageRow } from '../../engine/src/issue-fixtures.js';
import { MACHINE, withHome, withoutNative, type Home } from './issues-home.js';
import { fill, words } from './issue-words.js';

const manifestPath = path.resolve('packages', 'cli', 'package.json');
const manifest = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------------- IS31

interface Snapshot { models: Array<Record<string, unknown> & { model: string; tokenBucket: string; apiUsdBucket: string | null }> }
// Today's snapshot as telemetry show prints it, whether it is alone or one of a list.
function snapshotOf(home: Home): Snapshot {
  const printed = JSON.parse(home.run(['telemetry', 'show', '--json']).stdout) as unknown;
  const found: Snapshot[] = [];
  const look = (value: unknown): void => {
    if (typeof value === 'string' && value.startsWith('{')) { try { look(JSON.parse(value)); } catch { /* not a document */ } return; }
    if (value === null || typeof value !== 'object') return;
    if ((value as { schema?: unknown }).schema === 'aiplanaudit.telemetry.v1' && Array.isArray((value as Snapshot).models)) { found.push(value as Snapshot); return; }
    for (const item of Object.values(value)) look(item);
  };
  look(printed);
  assert.equal(found.length, 1, JSON.stringify(printed).slice(0, 400));
  return found[0]!;
}

test('IS31: reasoning tokens stand inside output, so the token range counts them once', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => { store.upsertRecord(usageRow({ id: 'codex:response:one', vendor: 'codex', at: atMinute('2026-11-14', 1), machineId: MACHINE, model: 'gpt-6-sol', inputTokens: 9000, outputTokens: 900, reasoningTokens: 600 })); });
    assert.deepEqual(snapshotOf(home).models.map((item) => [item.model, item.tokenBucket]), [['gpt-6-sol', '<10k']]);
  });
});

test('IS31: the snapshot gets no field from this release, and a model without a price still has no cost range', async () => {
  await withHome(async (home) => {
    await home.withStore((store) => {
      store.upsertRecord(usageRow({ id: 'codex:response:one', vendor: 'codex', at: atMinute('2026-11-14', 1), machineId: MACHINE, model: 'gpt-6-sol', inputTokens: 900 }));
      store.upsertRecord(usageRow({ id: 'codex:response:two', vendor: 'codex', at: atMinute('2026-11-14', 2), machineId: MACHINE, model: MADE_UP_MODEL, inputTokens: 900 }));
    });
    const snapshot = snapshotOf(home);
    assert.deepEqual(Object.keys(snapshot).sort(), ['calendarDay', 'cliVersion', 'daysHistoryHeld', 'installId', 'models', 'osFamily', 'quotaExchangeRateBuckets', 'schema', 'vendorsPresent']);
    assert.deepEqual(snapshot.models.map((item) => Object.keys(item).sort()), snapshot.models.map(() => ['apiUsdBucket', 'model', 'tokenBucket', 'vendor']));
    assert.deepEqual(snapshot.models.map((item) => item.apiUsdBucket).sort(), ['<1', null].sort());
    assert.doesNotMatch(JSON.stringify(snapshot), /pricedPart|unpriced/);
  });
});

// ------------------------------------------------------------------------------------------------------- IS15 and IS16

test('IS15 and IS16: the package asks for better-sqlite3 13.2.0 exactly, and that is the one installed', async () => {
  const asked = ((await manifest()).dependencies as Record<string, string>)['better-sqlite3'];
  const installed = JSON.parse(await readFile(createRequire(manifestPath).resolve('better-sqlite3/package.json'), 'utf8')) as { version: string };
  assert.deepEqual([asked, installed.version], ['13.2.0', '13.2.0']);
});

interface Doctor { store: { driver: string }; findings: Array<{ kind: string; severity: string; detail: string }> }
const driverFindings = (doctor: Doctor): unknown[] => doctor.findings.filter((item) => /driver/i.test(item.kind)).map((item) => [item.kind, item.severity, item.detail]);

test('IS15 and IS16: where the native driver cannot load, doctor warns that the fallback is in use and names its limit', async () => {
  await withHome(async (home) => {
    await home.withStore(() => undefined);
    const doctor = home.json<Doctor>(['doctor', '--json'], await withoutNative(home));
    assert.equal(doctor.store.driver, 'sql.js');
    assert.deepEqual(driverFindings(doctor), [['fallbackSqliteDriver', 'warn', fill(words.fallbackDriver, {})]]);
  });
});

test('IS15 and IS16: the fallback that a person asked for stays information, and the native driver gives no finding', async () => {
  await withHome(async (home) => {
    await home.withStore(() => undefined);
    const forced = driverFindings(home.json<Doctor>(['doctor', '--json'], { AIPLANAUDIT_FORCE_WASM: '1' })) as string[][];
    assert.deepEqual([forced.map(([kind, severity]) => [kind, severity]), driverFindings(home.json<Doctor>(['doctor', '--json']))], [[['wasmDriver', 'info']], []]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS27

test('IS27: the npm page has the issues page of the package\'s own repository, and its author', async () => {
  const { repository, bugs, author } = await manifest() as { repository: { url: string }; bugs?: { url?: string }; author?: unknown };
  const home = repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
  assert.match(home, /^https:\/\/github\.com\/[\w-]+\/[\w-]+$/);
  assert.deepEqual([bugs?.url, author], [`${home}/issues`, 'Stravica Works Ltd']);
});
