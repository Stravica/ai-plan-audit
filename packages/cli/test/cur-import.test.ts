import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openStore, storeDigest, type StoreRecord } from '../../engine/src/store/index.js';
import { prepareCursorFixture } from './cursor-fixture.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixtureFolder = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures');
const usage = path.join(fixtureFolder, 'usage', 'usage.csv');
const missingCore = path.join(fixtureFolder, 'usage', 'usage-missing-core.csv');
const twoUsers = path.join(fixtureFolder, 'usage', 'usage-two-users.csv');

const usageHeader = 'Date,Kind,Model,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost';

const oneRowUsage = (at: string): string => `${usageHeader}\n${at},On-Demand,synthetic-model,No,,,,,,0.00\n`;

const cursorLogRecord = (id: string, at: string, inputTokens: number, machineId: string): StoreRecord => ({
  id, vendor: 'cursor', machineId, accountId: null, sessionId: id, parentSessionId: null, projectKey: null,
  model: 'synthetic-model', tier: 'standard', inputTokens, outputTokens: 0, cacheReadTokens: 0,
  cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, at, localDay: at.slice(0, 10),
  readerVersion: 'cursor-log-1', sourceFile: `${id}.log`, sourceOffset: 0,
});

interface CliFixture {
  root: string;
  store: string;
  env: NodeJS.ProcessEnv;
  run: (args: string[]) => SpawnSyncReturns<string>;
}

async function withCliFixture(run: (fixture: CliFixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aiplanaudit-cur-import-'));
  const store = path.join(root, 'store');
  const fixture = await prepareCursorFixture(root, { copyFixture: false });
  const env = { ...fixture.env, TZ: 'UTC' };
  try {
    await run({
      root, store, env,
      run: (args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(env) }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('cursor import reads the usage CSV through the built CLI and is idempotent', async () => {
  await withCliFixture(async ({ store, run }) => {
    const first = run(['cursor', 'import', usage, '--json', '--quiet', '--store', store]);
    assert.equal(first.status, 0, first.stderr);
    const firstBody = JSON.parse(first.stdout) as {
      schema: string; rowsRead: number; added: number; unchanged: number; freeRows: number; receiptId: string;
    };
    assert.deepEqual({ schema: firstBody.schema, rowsRead: firstBody.rowsRead, added: firstBody.added,
      unchanged: firstBody.unchanged, freeRows: firstBody.freeRows }, {
      schema: 'aiplanaudit.cursorImport.v1', rowsRead: 4, added: 4, unchanged: 0, freeRows: 2,
    });

    const afterFirst = await openStore({ storeOverride: store, readonly: true });
    const firstDigest = storeDigest(afterFirst);
    assert.equal(afterFirst.cursorBilledUsage().length, 4);
    assert.deepEqual(afterFirst.cursorBilledUsage()[0], {
      eventDigest: afterFirst.cursorBilledUsage()[0]?.eventDigest,
      at: '2026-11-10T09:17:30.000Z', kind: 'On-Demand', model: 'synthetic-model-b', maxMode: false,
      cacheWriteTokens: null, inputTokens: null, cacheReadTokens: null, outputTokens: null, totalTokens: null,
      billedAmount: '0.00', free: true,
    });
    await afterFirst.close();

    const second = run(['cursor', 'import', usage, '--json', '--store', store]);
    assert.equal(second.status, 0, second.stderr);
    const secondBody = JSON.parse(second.stdout) as typeof firstBody;
    assert.equal(secondBody.added, 0);
    assert.equal(secondBody.unchanged, 4);
    assert.equal(secondBody.receiptId, firstBody.receiptId);
    const afterSecond = await openStore({ storeOverride: store, readonly: true });
    assert.equal(storeDigest(afterSecond), firstDigest);
    await afterSecond.close();
  });
});

test('cursor import ignores trailing and interior blank lines', async () => {
  await withCliFixture(async ({ root, run }) => {
    const source = await readFile(usage, 'utf8');
    const trailingBlank = path.join(root, 'trailing-blank.csv');
    const interiorBlank = path.join(root, 'interior-blank.csv');
    await writeFile(trailingBlank, `${source}\n`);
    await writeFile(interiorBlank, source.replace('\n', '\n\n'));

    const clean = run(['cursor', 'import', usage, '--json', '--quiet', '--store', path.join(root, 'clean-store')]);
    assert.equal(clean.status, 0, clean.stderr);
    const cleanBody = JSON.parse(clean.stdout) as { rowsRead: number; added: number; receiptId: string };
    const expected = { rowsRead: cleanBody.rowsRead, added: cleanBody.added, receiptId: cleanBody.receiptId };

    const cases: Array<[string, string]> = [[trailingBlank, 'trailing-store'], [interiorBlank, 'interior-store']];
    for (const [file, storeFolder] of cases) {
      const imported = run(['cursor', 'import', file, '--json', '--quiet', '--store', path.join(root, storeFolder)]);
      assert.equal(imported.status, 0, imported.stderr);
      const actual = JSON.parse(imported.stdout) as { rowsRead: number; added: number; receiptId: string };
      assert.deepEqual({ rowsRead: actual.rowsRead, added: actual.added, receiptId: actual.receiptId }, expected);
    }
  });
});

test('cursor import applies format, usage and unreadable-file exit codes', async () => {
  await withCliFixture(async ({ root, store, run }) => {
    const missing = run(['cursor', 'import', missingCore, '--store', store]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /missing required column Cost/);
    const mixed = run(['cursor', 'import', twoUsers, '--store', store]);
    assert.equal(mixed.status, 2);
    assert.match(mixed.stderr, /holds usage for more than one user/);
    assert.equal(run(['cursor', 'import']).status, 1);
    assert.equal(run(['cursor', 'import', usage, 'extra']).status, 1);
    assert.equal(run(['cursor', 'import', path.join(root, 'missing.csv'), '--store', store]).status, 3);
    const notCsv = path.join(root, 'not.csv');
    await writeFile(notCsv, 'not a cursor usage file\n');
    assert.equal(run(['cursor', 'import', notCsv, '--store', store]).status, 2);
  });
});

test('unknown headers, optional cells and mismatches are counted without storing sensitive cells', async () => {
  await withCliFixture(async ({ root, store, run }) => {
    const file = path.join(root, 'diagnostic.csv');
    const header = 'Model,Date,User,PR Author,Repo,PR Number,Cloud Agent ID,Automation ID,Kind,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost,Future Header';
    const row = '"synthetic-model-c","2026-11-10T09:18:45.000Z","user@example.com","optional-author-sentinel","optional-repo-sentinel","optional-number-sentinel","optional-cloud-sentinel","optional-automation-sentinel","Synthetic ""Quoted"" Kind","Future","10","2","30","4","47","0.03","unknown-extra-sentinel"';
    await writeFile(file, `${header}\n${row}\n`);
    const imported = run(['cursor', 'import', file, '--json', '--store', store]);
    assert.equal(imported.status, 0, imported.stderr);
    const result = JSON.parse(imported.stdout) as { unknownExtraHeaders: number; nonBlankOptionalCells: number;
      tokenMismatches: number; receiptId: string };
    assert.equal(result.unknownExtraHeaders, 1);
    assert.equal(result.nonBlankOptionalCells, 5);
    assert.equal(result.tokenMismatches, 1);

    const doctor = run(['doctor', '--json', '--store', store]);
    assert.equal(doctor.status, 0, doctor.stderr);
    const doctorBody = JSON.parse(doctor.stdout) as { vendors: Array<Record<string, unknown>> };
    const cursor = doctorBody.vendors.find((item) => item.vendor === 'cursor');
    assert.equal(cursor?.unknownExtraHeaders, 1);
    assert.equal(cursor?.nonBlankOptionalCells, 5);
    assert.equal(cursor?.tokenMismatches, 1);

    const opened = await openStore({ storeOverride: store, readonly: true });
    const event = opened.cursorBilledUsage()[0];
    assert.equal(event?.kind, 'Synthetic "Quoted" Kind');
    assert.equal(event?.maxMode, 'Future');
    const tables = opened.database.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    const storeText = tables.map(({ name }) => JSON.stringify(opened.database.all(`SELECT * FROM "${name}"`))).join('\n');
    const receiptText = opened.receipt(result.receiptId)?.body ?? '';
    assert.equal((JSON.parse(receiptText) as { cursorSources?: { localLog?: string } }).cursorSources?.localLog,
      'outside the span when neither --account nor --machine is used');
    await opened.close();
    const combined = `${storeText}\n${receiptText}\n${imported.stdout}\n${imported.stderr}`;
    for (const sentinel of ['user@example.com', 'optional-author-sentinel', 'optional-repo-sentinel',
      'optional-number-sentinel', 'optional-cloud-sentinel', 'optional-automation-sentinel', 'unknown-extra-sentinel']) {
      assert.equal(combined.includes(sentinel), false, sentinel);
    }
  });
});

test('reports count imported events inside the span and keep local log records outside it', async () => {
  await withCliFixture(async ({ root, store, run }) => {
    await prepareCursorFixture(root);
    const scan = run(['scan', '--vendor', 'cursor', '--json', '--store', store]);
    assert.equal(scan.status, 0, scan.stderr);
    const imported = run(['cursor', 'import', usage, '--json', '--store', store]);
    assert.equal(imported.status, 0, imported.stderr);
    const report = run(['report', '--vendor', 'cursor', '--by', 'day', '--no-scan', '--json', '--store', store]);
    assert.equal(report.status, 0, report.stderr);
    const body = JSON.parse(report.stdout) as {
      rows: Array<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWrite5mTokens: number;
        apiEquivalent: unknown; cursorBilled?: { amount: string; freeRows: number } }>;
      coverage: { cursorSources?: { billedUsage: { first: string; last: string }; localLog: string } };
      receiptId: string;
    };
    const sum = (field: 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWrite5mTokens') =>
      body.rows.reduce((total, row) => total + row[field], 0);
    assert.deepEqual({ input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadTokens'),
      cacheWrite: sum('cacheWrite5mTokens') }, { input: 512, output: 128, cacheRead: 720, cacheWrite: 195 });
    assert.ok(body.rows.every((row) => row.apiEquivalent === null));
    assert.deepEqual(body.rows.find((row) => row.cursorBilled)?.cursorBilled, { amount: '0.36', freeRows: 2 });
    assert.deepEqual(body.coverage.cursorSources, {
      billedUsage: { first: '2026-11-10T09:17:30.000Z', last: '2026-11-10T09:20:30.000Z' },
      localLog: 'outside the span when neither --account nor --machine is used',
    });

    const opened = await openStore({ storeOverride: store, readonly: true });
    assert.equal(opened.queryRecords({ vendor: 'cursor' }).length, 7);
    assert.equal(opened.cursorBilledUsage().length, 4);
    const receipt = JSON.parse(opened.receipt(body.receiptId)?.body ?? '{}') as {
      cursorBilled?: { amount: string; freeRows: number }; cursorSources?: unknown;
    };
    assert.deepEqual(receipt.cursorBilled, { amount: '0.36', freeRows: 2 });
    assert.deepEqual(receipt.cursorSources, body.coverage.cursorSources);
    await opened.close();

    const html = run(['export', '--format', 'html', '--vendor', 'cursor', '--store', store]);
    assert.equal(html.status, 0, html.stderr);
    assert.match(html.stdout, /Cursor billed \(file\)/);
    assert.match(html.stdout, />0\.36</);
    assert.match(html.stdout, new RegExp(body.receiptId));
  });
});

test('machine-filtered reports keep the local machine log figures after a cursor import', async () => {
  await withCliFixture(async ({ root, store, run }) => {
    await prepareCursorFixture(root);
    const scan = run(['scan', '--vendor', 'cursor', '--json', '--store', store]);
    assert.equal(scan.status, 0, scan.stderr);

    const opened = await openStore({ storeOverride: store, readonly: true });
    const machineId = opened.machineId;
    await opened.close();
    const reportArgs = ['report', '--vendor', 'cursor', '--by', 'day', '--no-scan', '--json',
      '--machine', machineId, '--store', store];
    const beforeImport = run(reportArgs);
    assert.equal(beforeImport.status, 0, beforeImport.stderr);
    const logOnly = JSON.parse(beforeImport.stdout) as { rows: Array<{ inputTokens: number }> };

    const imported = run(['cursor', 'import', usage, '--json', '--store', store]);
    assert.equal(imported.status, 0, imported.stderr);
    const afterImport = run(reportArgs);
    assert.equal(afterImport.status, 0, afterImport.stderr);
    const scoped = JSON.parse(afterImport.stdout) as {
      rows: Array<{ inputTokens: number; cursorBilled?: unknown }>;
    };
    const totalInput = (rows: Array<{ inputTokens: number }>) =>
      rows.reduce((total, row) => total + row.inputTokens, 0);
    assert.equal(totalInput(scoped.rows), totalInput(logOnly.rows));
    assert.ok(scoped.rows.every((row) => row.cursorBilled === undefined));
  });
});

test('separate cursor imports keep local log records in the gap between their spans', async () => {
  await withCliFixture(async ({ root, store, run }) => {
    const firstAt = '2026-11-01T12:00:00.000Z';
    const gapAt = '2026-11-05T12:00:00.000Z';
    const secondAt = '2026-11-20T12:00:00.000Z';
    const firstFile = path.join(root, 'first-usage.csv');
    const secondFile = path.join(root, 'second-usage.csv');
    await writeFile(firstFile, oneRowUsage(firstAt));
    await writeFile(secondFile, oneRowUsage(secondAt));

    const opened = await openStore({ storeOverride: store });
    opened.insertRecord(cursorLogRecord('cursor:first-span', firstAt, 111, opened.machineId));
    opened.insertRecord(cursorLogRecord('cursor:gap', gapAt, 7_777, opened.machineId));
    opened.insertRecord(cursorLogRecord('cursor:second-span', secondAt, 222, opened.machineId));
    await opened.close();

    for (const file of [firstFile, secondFile, firstFile]) {
      const imported = run(['cursor', 'import', file, '--json', '--store', store]);
      assert.equal(imported.status, 0, imported.stderr);
    }
    const report = run(['report', '--vendor', 'cursor', '--by', 'day', '--no-scan', '--json', '--store', store]);
    assert.equal(report.status, 0, report.stderr);
    const body = JSON.parse(report.stdout) as {
      rows: Array<{ inputTokens: number }>;
      coverage: { cursorSources?: { billedUsage: Array<{ first: string; last: string }>; localLog: string } };
      receiptId: string;
    };
    assert.equal(body.rows.reduce((total, row) => total + row.inputTokens, 0), 7_777);
    assert.deepEqual(body.coverage.cursorSources, {
      billedUsage: [{ first: firstAt, last: firstAt }, { first: secondAt, last: secondAt }],
      localLog: 'outside the spans when neither --account nor --machine is used',
    });

    const stored = await openStore({ storeOverride: store, readonly: true });
    const receipt = JSON.parse(stored.receipt(body.receiptId)?.body ?? '{}') as { cursorSources?: unknown };
    assert.deepEqual(receipt.cursorSources, body.coverage.cursorSources);
    await stored.close();
  });
});

test('cursor import result line reads one row in the singular and names the usage file dates', async () => {
  const { formatCursorImport } = await import('../src/verbs/import.js');
  const result = (rows: number) => ({ rowsRead: rows, added: rows, unchanged: 0, first: '2026-10-02T00:00:00.000Z', last: '2026-10-03T00:00:00.000Z' }) as never;
  assert.equal(formatCursorImport(result(1)), 'cursor import: 1 row read, 1 added, 0 unchanged. Usage file dates: 2026-10-02T00:00:00.000Z to 2026-10-03T00:00:00.000Z');
  assert.equal(formatCursorImport(result(2)), 'cursor import: 2 rows read, 2 added, 0 unchanged. Usage file dates: 2026-10-02T00:00:00.000Z to 2026-10-03T00:00:00.000Z');
});
