import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import { buildReconcile, parseCcusage } from '../../engine/src/reconcile/index.js';
import { acquireStoreLock, openStore, recordContent, storeDigest, type StoreRecord } from '../../engine/src/store/index.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const fixtures = path.resolve('packages', 'engine', 'src', 'reconcile', 'fixtures', 'ccusage-20.0.50');

function run(args: string[], root: string) {
  const home = path.join(root, 'home');
  const store = path.join(root, 'store');
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv({ ...process.env,
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, AIPLANAUDIT_HOME: store }) });
}

function record(input: Partial<StoreRecord> = {}): StoreRecord {
  return {
    id: input.id ?? 'claude:main:request:0', vendor: input.vendor ?? 'claude', machineId: input.machineId ?? 'machine-synthetic',
    accountId: input.accountId ?? null, sessionId: input.sessionId ?? 'session-synthetic', parentSessionId: input.parentSessionId ?? null,
    projectKey: null, model: input.model ?? 'claude-sonnet-4-5', tier: 'standard', inputTokens: input.inputTokens ?? 100,
    outputTokens: input.outputTokens ?? 10, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
    reasoningTokens: input.reasoningTokens ?? 0, at: '2026-01-15T12:00:00.000Z', localDay: '2026-01-15',
    readerVersion: input.readerVersion ?? (input.vendor === 'codex' ? 'codex-2' : 'claude-2'), sourceFile: input.sourceFile ?? 'source-synthetic',
    sourceOffset: input.sourceOffset ?? 10,
  };
}

async function seed(root: string, records: StoreRecord[]): Promise<void> {
  const store = await openStore({ storeOverride: path.join(root, 'store') });
  try {
    for (const item of records) store.insertRecord({ ...item, machineId: store.machineId });
    store.insertQuotaObservation(makeQuotaObservation({ vendor: records[0]?.vendor === 'codex' ? 'codex' : 'claude',
      machineId: store.machineId, accountId: null, windowLabel: '5h', windowMinutes: 300, usedPercent: 37.5,
      resetsAt: '2026-01-15T15:00:00.000Z', observedAt: '2026-01-15T12:30:00.000Z', scope: 'all-models',
      source: records[0]?.vendor === 'codex' ? 'rollout' : 'statusline' }));
  } finally { await store.close(); }
}

type ReconcileDocument = {
  schema: string;
  receiptId: string;
  rows: Array<{ scope: string; model: string | null; difference: { totalTokens: number; costMicroUnits: number | null };
    categories: Record<string, { tokenDifference: number; costMicroUnitsDifference: number | null; evidenceCount: number }> }>;
  quotaObservations: Array<{ usedPercent: number }>;
  findings: Array<{ kind: string; severity: string }>;
  corrections: Array<{ reason: string; category: string }>;
};

async function categoryDocument(root: string, fixture: string): Promise<ReconcileDocument> {
  const result = run(['reconcile', '--ccusage', path.join(fixtures, fixture), '--json', '--no-scan'], root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const document = JSON.parse(result.stdout) as ReconcileDocument;
  for (const row of document.rows) {
    assert.equal(Object.values(row.categories).reduce((sum, item) => sum + item.tokenDifference, 0), row.difference.totalTokens);
    if (row.difference.costMicroUnits !== null) {
      assert.equal(Object.values(row.categories).reduce((sum, item) => sum + (item.costMicroUnitsDifference ?? 0), 0),
        row.difference.costMicroUnits);
    }
  }
  return document;
}

test('reconcile accepts empty synthetic Claude and Codex daily documents', async () => {
  await withTempFolder(async (root) => {
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    await store.close();
    const emptyDocuments = [
      { vendor: 'claude', totals: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0,
        cacheReadTokens: 0, totalTokens: 0, totalCost: 0 } },
      { vendor: 'codex', totals: { inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
        cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUSD: 0 } },
    ];
    for (const { vendor, totals } of emptyDocuments) {
      const file = path.join(root, `${vendor}-empty-synthetic.json`);
      await writeFile(file, JSON.stringify({ daily: [], totals }));
      const table = run(['reconcile', '--ccusage', file, '--no-scan'], root);
      assert.equal(table.status, 0, table.stderr);
      assert.equal(table.stderr, '');
      const lines = table.stdout.trim().split('\n');
      assert.equal(lines.length, 3);
      assert.match(lines[0] ?? '', /^Scope {2}Day/);
      assert.match(lines[1] ?? '', /^No vendor data; 0 unknown event types \(see doctor\); prices /);
      assert.match(lines[2] ?? '', /^receipt r-[a-f0-9]{24}$/);

      const json = run(['reconcile', '--ccusage', file, '--json', '--no-scan'], root);
      assert.equal(json.status, 0, json.stderr);
      assert.equal(json.stderr, '');
      const document = JSON.parse(json.stdout) as ReconcileDocument & {
        coverage: { vendors: string[]; heldFrom: string | null };
      };
      assert.deepEqual(document.rows, []);
      assert.deepEqual(document.coverage.vendors, []);
      assert.equal(document.coverage.heldFrom, null);
      assert.match(document.receiptId, /^r-[a-f0-9]{24}$/);
    }

    const nonZero = path.join(root, 'claude-empty-non-zero-synthetic.json');
    await writeFile(nonZero, JSON.stringify({ daily: [], totals: { ...emptyDocuments[0]?.totals, totalCost: 0.01 } }));
    const refused = run(['reconcile', '--ccusage', nonZero, '--json', '--no-scan'], root);
    assert.equal(refused.status, 2);
    assert.equal((JSON.parse(refused.stdout) as { findings: Array<{ kind: string }> }).findings[0]?.kind, 'ccusageInvalid');
  });
});

test('reconcile categorises Claude subagent records with counted evidence', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record(), record({ id: 'claude:child:request:0', sessionId: 'child-synthetic', parentSessionId: 'session-synthetic', inputTokens: 50, outputTokens: 5 })]);
    const document = await categoryDocument(root, 'subagents-claude.json');
    const row = document.rows.find((item) => item.scope === 'model');
    assert.equal(row?.categories.subagents?.tokenDifference, 55);
    assert.equal(row?.categories.subagents?.evidenceCount, 1);
  });
});

test('reconcile categorises rewritten Claude message groups from stored envelopes', async () => {
  await withTempFolder(async (root) => {
    const final = record();
    await seed(root, [final]);
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const envelope = (input: number, output: number) => JSON.stringify({ type: 'assistant', sessionId: final.sessionId,
        requestId: 'request', timestamp: final.at, message: { id: 'main', role: 'assistant', model: final.model,
          content: [], usage: { input_tokens: input, output_tokens: output } } });
      store.insertRawEvent({ vendor: 'claude', sourceFile: final.sourceFile, sourceOffset: 1, sniffedVersion: '2.1.325',
        readerVersion: 'claude-2', eventKind: 'assistant', becameRecord: true, envelope: envelope(80, 8) });
      store.insertRawEvent({ vendor: 'claude', sourceFile: final.sourceFile, sourceOffset: 10, sniffedVersion: '2.1.325',
        readerVersion: 'claude-2', eventKind: 'assistant', becameRecord: true, envelope: envelope(100, 10) });
    } finally { await store.close(); }
    const document = await categoryDocument(root, 'rewritten-transcripts-claude.json');
    const row = document.rows.find((item) => item.scope === 'model');
    assert.equal(row?.categories.rewrittenTranscripts?.tokenDifference, 22);
    assert.equal(row?.categories.rewrittenTranscripts?.evidenceCount, 1);
  });
});

test('reconcile categorises same-token cost differences as price table evidence', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const document = await categoryDocument(root, 'price-table-claude.json');
    const row = document.rows.find((item) => item.scope === 'model');
    assert.equal(row?.difference.totalTokens, 0);
    assert.notEqual(row?.categories.priceTable?.costMicroUnitsDifference, 0);
    assert.equal(row?.categories.priceTable?.evidenceCount, 1);
  });
});

test('reconcile categorises Codex fork and resume sessions with counted evidence', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record({ id: 'codex:response:main', vendor: 'codex', model: 'gpt-6-sol' }),
      record({ id: 'codex:response:child', vendor: 'codex', model: 'gpt-6-sol', sessionId: 'fork-synthetic',
        parentSessionId: 'session-synthetic', inputTokens: 40, outputTokens: 4 })]);
    const document = await categoryDocument(root, 'forks-and-resumes-codex.json');
    const row = document.rows.find((item) => item.scope === 'model');
    assert.equal(row?.categories.forksAndResumes?.tokenDifference, 44);
    assert.equal(row?.categories.forksAndResumes?.evidenceCount, 1);
  });
});

test('reconcile leaves every unexplained token and cost difference in unknown', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const document = await categoryDocument(root, 'unknown-claude.json');
    const row = document.rows.find((item) => item.scope === 'model');
    assert.equal(row?.categories.unknown?.tokenDifference, 33);
    assert.equal(row?.categories.unknown?.evidenceCount, 1);
    assert.ok(document.findings.some((finding) => finding.kind === 'unknownDifference' && finding.severity === 'warn'));
  });
});

test('reconcile shows day and model rows, stored quota, coverage and receipt', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const document = await categoryDocument(root, 'price-table-claude.json');
    assert.equal(document.schema, 'aiplanaudit.reconcile.v1');
    assert.deepEqual(document.rows.map((row) => row.scope), ['day', 'model']);
    assert.equal(document.quotaObservations[0]?.usedPercent, 37.5);
    assert.match(document.receiptId, /^r-[a-f0-9]{24}$/);
    const receipt = run(['receipt', document.receiptId, '--json'], root);
    assert.equal(receipt.status, 0, receipt.stderr);
    assert.equal(JSON.parse(receipt.stdout).kind, 'reconcile');
  });
});

test('reconcile table, CSV and NDJSON keep result and coverage streams separate', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const fixture = path.join(fixtures, 'price-table-claude.json');
    const table = run(['reconcile', '--ccusage', fixture, '--no-scan'], root);
    assert.equal(table.status, 0);
    assert.match(table.stdout, /priceTable:/);
    assert.match(table.stdout, /receipt r-/);
    const csv = run(['reconcile', '--ccusage', fixture, '--csv', '--no-scan'], root);
    assert.equal(csv.status, 0);
    assert.match(csv.stdout, /^scope,day,model,/);
    assert.match(csv.stderr, /receipt r-/);
    assert.doesNotMatch(csv.stdout, /receipt r-/);
    const ndjson = run(['reconcile', '--ccusage', fixture, '--ndjson', '--no-scan'], root);
    assert.equal(ndjson.status, 0);
    for (const line of ndjson.stdout.trim().split('\n')) JSON.parse(line);
    assert.match(ndjson.stderr, /unknown event types/);
  });
});

test('reasoned corrections use migration 4, preserve records and appear in the receipt audit trail', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const storeBefore = await openStore({ storeOverride: path.join(root, 'store'), readonly: true });
    const beforeRecord = recordContent(storeBefore.records()[0] as StoreRecord);
    await storeBefore.close();
    const result = run(['reconcile', '--ccusage', path.join(fixtures, 'unknown-claude.json'), '--json', '--no-scan',
      '--correct-day', '2026-01-15', '--correct-model', 'claude-sonnet-4-5', '--correct-category', 'unknown',
      '--correct-tokens', '-33', '--correct-cost-micro-usd', '0', '--reason', 'synthetic fixture alignment'], root);
    assert.equal(result.status, 0, result.stderr);
    const document = JSON.parse(result.stdout) as ReconcileDocument;
    assert.equal(document.corrections.at(-1)?.reason, 'synthetic fixture alignment');
    const receipt = JSON.parse(run(['receipt', document.receiptId, '--json'], root).stdout);
    assert.equal(receipt.auditTrail.at(-1)?.reason, 'synthetic fixture alignment');
    const storeAfter = await openStore({ storeOverride: path.join(root, 'store'), readonly: true });
    assert.equal(storeAfter.schemaVersion, 6);
    assert.equal(recordContent(storeAfter.records()[0] as StoreRecord), beforeRecord);
    assert.equal(storeAfter.database.all('SELECT * FROM corrections').length, 1);
    await storeAfter.close();
  });
});

test('reconcile fail thresholds and ccusage file failures use exits 1, 2 and 3 with clean streams', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const fixture = path.join(fixtures, 'unknown-claude.json');
    assert.equal(run(['reconcile', '--ccusage', fixture, '--json', '--no-scan', '--fail-on', 'warn'], root).status, 2);
    assert.equal(run(['reconcile', '--ccusage', fixture, '--fail-on', 'loud'], root).status, 1);
    assert.equal(run(['reconcile', '--json'], root).status, 1);
    const malformed = path.join(root, 'malformed.json');
    await import('node:fs/promises').then(({ writeFile }) => writeFile(malformed, '{"daily":[]}'));
    const invalid = run(['reconcile', '--ccusage', malformed, '--json', '--no-scan'], root);
    assert.equal(invalid.status, 2);
    assert.equal(JSON.parse(invalid.stdout).findings[0].kind, 'ccusageInvalid');
    assert.equal(invalid.stderr, '');
    const unreadable = run(['reconcile', '--ccusage', path.join(root, 'missing.json'), '--json', '--no-scan'], root);
    assert.equal(unreadable.status, 3);
    assert.equal(JSON.parse(unreadable.stdout).findings[0].kind, 'ccusageUnreadable');
    assert.equal(unreadable.stderr, '');
    assert.equal(run(['reconcile', '--ccusage', fixture, '--wat'], root).status, 1);
  });
});

test('reconcile fixtures carry a synthetic ccusage version header and exact known shapes', async () => {
  const header = await readFile(path.join(fixtures, 'README.md'), 'utf8');
  assert.match(header, /synthetic and mirrors the documented ccusage 20\.0\.50 daily JSON shape/);
  for (const name of ['subagents-claude.json', 'rewritten-transcripts-claude.json', 'price-table-claude.json',
    'forks-and-resumes-codex.json', 'unknown-claude.json']) {
    const document = JSON.parse(await readFile(path.join(fixtures, name), 'utf8')) as { daily: unknown[]; totals: object };
    assert.deepEqual(Object.keys(document).sort(), ['daily', 'totals']);
    assert.equal(document.daily.length, 1);
    assert.ok(document.totals);
  }
});

test('store digest covers corrections after migration 4', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const before = await openStore({ storeOverride: path.join(root, 'store') });
    const first = storeDigest(before);
    before.database.run(`INSERT INTO corrections
      (id, sourceHash, vendor, localDay, model, category, tokenDelta, costMicroUnitsDelta, reason, author, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ['c-synthetic', 'hash', 'claude', '2026-01-15', 'claude-sonnet-4-5',
      'unknown', 1, 0, 'synthetic reason', 'user', '2026-01-15T13:00:00.000Z']);
    assert.notEqual(storeDigest(before), first);
    await before.close();
  });
});

test('reconcile bounds its record query and does not use an unfiltered records read', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const store = await openStore({ storeOverride: path.join(root, 'store'), readonly: true });
    store.records = () => { throw new Error('unbounded records read'); };
    const parsed = parseCcusage(await readFile(path.join(fixtures, 'price-table-claude.json'), 'utf8'));
    const result = buildReconcile(store, parsed, {}, []);
    assert.equal(result.rows.length, 2);
    await store.close();
  });
});

test('reconcile result survives a failed receipt write', async () => {
  await withTempFolder(async (root) => {
    await seed(root, [record()]);
    const release = await acquireStoreLock(path.join(root, 'store'));
    try {
      const result = run(['reconcile', '--ccusage', path.join(fixtures, 'price-table-claude.json'), '--json', '--no-scan'], root);
      assert.equal(result.status, 0);
      assert.equal((JSON.parse(result.stdout) as { schema: string }).schema, 'aiplanaudit.reconcile.v1');
      assert.match(result.stderr, /could not be stored/);
    } finally { await release(); }
  });
});
