// Five faults in the commands, through the built command line (C1 to C5): the summary of one model, an id beside --for, a
// receipt saved without figures, a status line command that ends at once, and a store of a newer version. The words of a
// new sentence are not pinned here. Each run has a scratch home of its own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { atMinute, usageRow } from '../../engine/src/issue-fixtures.js';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import { storeDigest, type Store, type StoredReceipt } from '../../engine/src/store/index.js';
import { installRecordPath, readCaptureFailures, type StatuslineInstallRecord } from '../../engine/src/statusline/index.js';
import { bin, environmentOf, MACHINE, rowsOf, withHome, type Home, type Ran } from './issues-home.js';
import { spawnEnv } from './spawn-env.js';

const UNTIL = '2026-10-30';
const MODEL = 'gpt-6-sol';

// Three weeks of one Codex limit: it rises by ten points in each, over 1,000, 2,000 and 4,000 tokens of one model.
function plantUsage(store: Store): void {
  for (const [day, inputTokens] of [['2026-10-12', 1000], ['2026-10-19', 2000], ['2026-10-26', 4000]] as const) {
    const reading = (minute: number, usedPercent: number): void => {
      store.insertQuotaObservation(makeQuotaObservation({ vendor: 'codex', machineId: MACHINE, accountId: 'account-one', windowLabel: '5h', windowMinutes: 300,
        usedPercent, resetsAt: `${day}T20:00:00.000Z`, observedAt: atMinute(day, minute), scope: 'all-models', source: 'rollout' }));
    };
    reading(0, 10);
    store.upsertRecord(usageRow({ id: `codex:response:${day}`, vendor: 'codex', at: atMinute(day, 5), machineId: MACHINE, accountId: 'account-one', model: MODEL, inputTokens }));
    reading(9, 20);
  }
}

const RECEIPT_ID = /r-[0-9a-f]{24}/;
const receiptIdIn = (result: Ran): string => {
  const id = RECEIPT_ID.exec(result.stdout)?.[0];
  assert.ok(id, `no receipt id: ${result.stdout}${result.stderr}`);
  return id;
};
const linesOf = (result: Ran): string[] => result.stdout.trimEnd().split('\n');
// One line that says something, after the tool's name.
const ONE_SENTENCE = /^aiplanaudit: \S[^\n]*\n$/;

// ----------------------------------------------------------------------------------------------------------------- C1

const summariesIn = (result: Ran): string[] => linesOf(result).filter((line) => line.includes(': median '));

test('C1: rate --model and its saved receipt print the summary of that model, with its name', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const printed = home.run(['rate', '--model', MODEL, '--until', UNTIL, '--no-scan']);
    assert.equal(printed.status, 0, printed.stderr);
    const saved = home.run(['receipt', receiptIdIn(printed)]);
    assert.equal(saved.status, 0, saved.stderr);
    for (const [name, result] of Object.entries({ command: printed, receipt: saved })) {
      const summaries = summariesIn(result);
      assert.equal(summaries.length, 1, `${name}: ${result.stdout}`);
      // Weeks of 100, 200 and 400 tokens to a point: the median of the first two is 150, and 400 is 166.7% above it.
      for (const part of ['codex', '5h', MODEL, '150', '+166.7%']) assert.ok(summaries[0]!.includes(part), `${name}: no ${part} in ${summaries[0]}`);
    }
  });
});

test('C1: without --model the command and its receipt print the lines they print today', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const printed = home.run(['rate', '--until', UNTIL, '--no-scan']);
    const id = receiptIdIn(printed);
    assert.deepEqual(linesOf(printed).slice(0, 8), [
      'Vendor  Window  Week      Model       Tokens/%  API micro-USD/%  State',
      'codex   5h      2026-W42  all              100             200  usable',
      'codex   5h      2026-W42  gpt-6-sol        100             200  usable',
      'codex   5h      2026-W43  all              200             400  reset',
      'codex   5h      2026-W43  gpt-6-sol        200             400  usable',
      'codex   5h      2026-W44  all              400             800  reset',
      'codex   5h      2026-W44  gpt-6-sol        400             800  usable',
      'codex 5h: median 150, trend +166.7%',
    ]);
    assert.equal(linesOf(printed).at(-1), `receipt ${id}`);
    assert.equal(summariesIn(printed).length, 1);
    assert.equal(home.run(['receipt', id]).stdout, `# Receipt ${id}\n\nKind: rate\nOptions: {"until":"${UNTIL}"}\n\ncodex 5h: median 150, trend +166.7%\n`);
  });
});

// ----------------------------------------------------------------------------------------------------------------- C2

const everything = (home: Home): Promise<unknown> => home.withStore((store) => ({ rows: rowsOf(store), digest: storeDigest(store) }));

for (const known of [true, false]) {
  test(`C2: receipt refuses ${known ? 'a saved id' : 'an unknown id'} beside --for and writes nothing`, async () => {
    await withHome(async (home) => {
      await home.withStore(plantUsage);
      const saved = home.json<{ receiptId: string }>(['report', '--by', 'week', '--json', '--no-scan']).receiptId;
      assert.match(saved, RECEIPT_ID);
      const id = known ? saved : 'r-000000000000000000000000';
      const before = await everything(home);
      for (const args of [[id, '--for'], ['--for', id], [id, '--for', '--json'], [id, '--for', '--by', 'day']]) {
        const result = home.run(['receipt', ...args]);
        assert.deepEqual([result.status, result.stdout], [1, ''], args.join(' '));
        assert.match(result.stderr, ONE_SENTENCE, args.join(' '));
        assert.deepEqual(await everything(home), before, args.join(' '));
      }
    });
  });
}

// ----------------------------------------------------------------------------------------------------------------- C3

const OLDER = '2026-10-27T08:00:00.000Z';
const receiptRow = (home: Home, id: string): Promise<StoredReceipt | undefined> => home.withStore((store) => {
  const row = store.receipt(id);
  return row && { ...row };
});
const rewrite = (home: Home, id: string, body: string): Promise<void> => home.withStore((store) => {
  store.database.run('UPDATE receipts SET body = ?, createdAt = ? WHERE id = ?', [body, OLDER, id]);
});
const figuresOf = { quota: 'rows', rate: 'summaries', drift: 'rows' } as const;

for (const [verb, field] of Object.entries(figuresOf)) {
  const command = [verb, '--no-scan', ...(verb === 'quota' ? [] : ['--until', UNTIL])];

  test(`C3: ${verb} gives its figures to a receipt that was saved without them, whose id and date stay`, async () => {
    await withHome(async (home) => {
      await home.withStore(plantUsage);
      const id = receiptIdIn(home.run(command));
      const made = (await receiptRow(home, id))!;
      const text = home.run(['receipt', id]).stdout;
      const { [field]: figures, ...without } = JSON.parse(made.body) as Record<string, unknown>;
      assert.ok(Array.isArray(figures) && figures.length > 0, made.body);
      await rewrite(home, id, JSON.stringify(without));
      assert.notEqual(home.run(['receipt', id]).stdout, text);
      assert.equal(receiptIdIn(home.run(command)), id);
      const row = (await receiptRow(home, id))!;
      assert.deepEqual(JSON.parse(row.body), JSON.parse(made.body));
      assert.deepEqual([row.id, row.inputsHash, row.createdAt], [id, made.inputsHash, OLDER]);
      assert.equal(home.run(['receipt', id]).stdout, text);
    });
  });

  test(`C3: ${verb} leaves a saved receipt that has figures as it is`, async () => {
    await withHome(async (home) => {
      await home.withStore(plantUsage);
      const id = receiptIdIn(home.run(command));
      const body = JSON.parse((await receiptRow(home, id))!.body) as Record<string, unknown[]>;
      // The same receipt with its first figure left standing twice: not what the run would save.
      await rewrite(home, id, JSON.stringify({ ...body, [field]: [body[field]![0], ...body[field]!] }));
      const before = await receiptRow(home, id);
      assert.equal(receiptIdIn(home.run(command)), id);
      assert.deepEqual(await receiptRow(home, id), before);
    });
  });
}

test('C3: a saved report receipt stays as it is, whatever it holds', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const report = (): string => home.json<{ receiptId: string }>(['report', '--json', '--no-scan']).receiptId;
    const id = report();
    const { total, ...without } = JSON.parse((await receiptRow(home, id))!.body) as Record<string, unknown>;
    assert.ok(total);
    await rewrite(home, id, JSON.stringify(without));
    const before = await receiptRow(home, id);
    assert.equal(report(), id);
    assert.deepEqual(await receiptRow(home, id), before);
  });
});

// ----------------------------------------------------------------------------------------------------------------- C4

const HOOK = ['statusline'];
const reading = (percent: number): string => JSON.stringify({ rate_limits: { five_hour: { used_percentage: percent, resets_at: 1_798_000_000 } } });

// The store is there before the hook runs, as after any other command.
async function installHook(home: Home, previousCommand: string | null): Promise<void> {
  await home.withStore(() => undefined);
  const record: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: 'test', fileExisted: true,
    previousStatusLine: previousCommand === null ? null : '{}', installedStatusLine: '{}', afterHash: 'test', previousCommand, hookCommand: 'aiplanaudit statusline' };
  await writeFile(installRecordPath(home.store), JSON.stringify(record));
}
const storedPercents = (home: Home): Promise<number[]> => home.withStore((store) => store.quotaObservations().map((row) => row.usedPercent).sort((left, right) => left - right));

test('C4: a chained command that ends at once without reading loses no reading: 12 of 12', async () => {
  await withHome(async (home) => {
    await installHook(home, 'echo ok');
    const percents = Array.from({ length: 12 }, (_, index) => index + 1);
    for (const percent of percents) {
      const result = home.run(HOOK, {}, reading(percent));
      assert.deepEqual([result.status, result.stdout.trim(), result.stderr], [0, 'ok', '']);
    }
    assert.deepEqual(await storedPercents(home), percents);
    assert.deepEqual(await readCaptureFailures(home.store), {});
  });
});

test('C4: a chained command that ends at once with an error keeps its exit code, and the reading is stored', async () => {
  await withHome(async (home) => {
    await installHook(home, 'exit 3');
    const result = home.run(HOOK, {}, reading(21));
    assert.deepEqual([result.status, result.stdout], [3, '']);
    assert.deepEqual(await storedPercents(home), [21]);
  });
});

test('C4: a chained command that reads its input gets all of it, and the reading is stored', async () => {
  if (process.platform === 'win32') { assert.equal(process.platform, 'win32'); return; }
  await withHome(async (home) => {
    await installHook(home, 'cat; exit 4');
    const result = home.run(HOOK, {}, reading(22));
    assert.deepEqual([result.status, result.stdout], [4, reading(22)]);
    assert.deepEqual(await storedPercents(home), [22]);
  });
});

test('C4: without a chained command the reading is stored', async () => {
  await withHome(async (home) => {
    await installHook(home, null);
    const result = home.run(HOOK, {}, reading(23));
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.deepEqual(await storedPercents(home), [23]);
  });
});

// The hook with a whole reading written to it and its input left open: its exit code, once it ends by itself.
async function runOpenEnded(home: Home): Promise<number | null> {
  const hook = spawn(process.execPath, [bin, ...HOOK], { stdio: ['pipe', 'ignore', 'ignore'], env: spawnEnv(environmentOf(home.root)) });
  let timer: NodeJS.Timeout | undefined;
  try {
    const ended = new Promise<number | null>((resolve, reject) => { hook.once('error', reject); hook.once('exit', (code) => resolve(code)); });
    hook.stdin.on('error', () => undefined);
    hook.stdin.write(reading(24));
    // Generous on purpose: it only says that the hook does not wait for the end of its input.
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the hook did not end while its input stayed open')), 10_000); });
    return await Promise.race([ended, late]);
  } finally {
    if (timer) clearTimeout(timer);
    hook.stdin.destroy();
    if (hook.exitCode === null && hook.signalCode === null) hook.kill('SIGKILL');
  }
}

const openEnded: Array<[title: string, command: string | null, code: number]> = [
  ['a chained command that ends at once', 'echo ok', 0], ['a chained command that ends at once with an error', 'exit 3', 3], ['no chained command', null, 0]];
for (const [title, command, code] of openEnded) {
  test(`C4: input that never ends is counted under budgetExceeded, which doctor shows, with ${title}`, async () => {
    await withHome(async (home) => {
      await installHook(home, command);
      assert.equal(await runOpenEnded(home), code);
      assert.deepEqual(await storedPercents(home), []);
      assert.deepEqual(await readCaptureFailures(home.store), { budgetExceeded: 1 });
      const doctor = home.json<{ statusline: { captureFailures: Record<string, number> } }>(['doctor', '--json']);
      assert.deepEqual(doctor.statusline.captureFailures, { budgetExceeded: 1 });
    });
  });
}

// ----------------------------------------------------------------------------------------------------------------- C5

test('C5: a store that a newer version made is refused with exit 3 and a sentence of its own, and stays as it is', async () => {
  await withHome(async (home) => {
    await mkdir(home.claude, { recursive: true });
    await mkdir(path.join(home.codex, 'sessions'), { recursive: true });
    await home.withStore((store) => {
      plantUsage(store);
      store.database.run("UPDATE meta SET value = '8' WHERE key = 'schemaVersion'");
    });
    const file = path.join(home.store, 'store.db');
    const before = await readFile(file);
    const said: string[] = [];
    for (const args of [['report', '--no-scan'], ['scan'], ['doctor']]) {
      const result = home.run(args);
      assert.equal(result.status, 3, `${args.join(' ')}: ${result.stderr}`);
      const sentences = result.stderr.split('\n').filter((line) => /^aiplanaudit: \S/.test(line));
      assert.equal(sentences.length, 1, `${args.join(' ')}: ${result.stderr}`);
      assert.ok(before.equals(await readFile(file)), `${args.join(' ')} changed the store`);
      said.push(...sentences);
    }
    // The bare sentence named the two schemas, and neither the newer version nor what to do.
    assert.deepEqual(said.filter((sentence) => sentence.includes('binary schema')), []);
  });
});
