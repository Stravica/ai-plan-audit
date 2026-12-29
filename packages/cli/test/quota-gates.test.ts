// The gates of `quota` (`--max-age`, `--fail-over`, `--fail-on`) and `--no-receipt`, through the real entry point
// (0.2.0, B1: QF11 and QF12). Ages are real time here, so each stands minutes away from its limit; the exact boundary is
// tested where it can be, on the percent and the severity.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import {
  eventsWith, limit, lines, modelScope, needsStandIn, observed, seedReading, withHome, type GateReason, type Home, type QuotaJson, type SeedReading, type ToolResult,
} from './claude-stand-in.js';
import { said, saidLike, words, type WordId } from './fetch-words.js';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const at = (sinceNow: number): string => new Date(Date.now() + sinceNow).toISOString();

const seed = (home: Home, ...readings: SeedReading[]): Promise<void> =>
  home.open((store) => { for (const reading of readings) seedReading(store, makeQuotaObservation, reading); });

interface Gated { document: QuotaJson; result: ToolResult; codes: string[] }

// Runs `quota --json` with a gate and checks what every gate does: the document as usual, its verdict, the exit code and,
// when it fails, one line on standard error.
async function gated(home: Home, args: string[], passes: boolean, label: string): Promise<Gated> {
  const result = await home.run(['quota', '--no-scan', '--json', ...args]);
  assert.equal(result.status, passes ? 0 : 2, `${label}: ${args.join(' ')} ${passes ? 'passes' : 'fails with exit 2'}: ${result.stderr}`);
  const document = JSON.parse(result.stdout) as QuotaJson;
  assert.equal(document.schema, 'aiplanaudit.quota.v1');
  assert.equal(document.gate?.passed, passes, label);
  assert.equal((document.gate?.reasons.length ?? 0) > 0, !passes, label);
  if (passes) assert.equal(result.stderr, '', label);
  else assert.equal(result.stderr.trimEnd().split('\n').length, 1, `${label}: more than one line on standard error: ${result.stderr}`);
  return { document, result, codes: (document.gate?.reasons ?? []).map((reason) => reason.code) };
}

test('QF11: --max-age passes a fresh reading and fails an old one, and freshness says so', async () => {
  await withHome(async (home) => {
    const newest = at(-90 * minute);
    await seed(home, { usedPercent: 10, observedAt: at(-3 * day) }, { usedPercent: 12, observedAt: newest },
      { vendor: 'codex', source: 'rollout', accountId: 'account', usedPercent: 1, observedAt: at(-minute) });
    for (const [age, seconds] of [['2h', 7_200], ['100m', 6_000], ['1d', 86_400]] as const) {
      const { document } = await gated(home, ['--vendor', 'claude', '--max-age', age], true, age);
      assert.deepEqual(document.freshness, { vendor: 'claude', newestObservedAt: newest, maxAgeSeconds: seconds, fresh: true });
      assert.deepEqual(document.gate, { passed: true, reasons: [] });
    }
    for (const [age, seconds] of [['1h', 3_600], ['80m', 4_800], ['1m', 60]] as const) {
      // A fresh reading of the other vendor does not help.
      const { document, codes, result } = await gated(home, ['--vendor', 'claude', '--max-age', age], false, age);
      assert.deepEqual(codes, ['stale']);
      assert.deepEqual(document.freshness, { vendor: 'claude', newestObservedAt: newest, maxAgeSeconds: seconds, fresh: false });
      assert.match(result.stderr, saidLike('BW-06.b'));
      assert.equal(observed(document).length, 1, 'quota was not printed as usual');
    }
    await gated(home, ['--vendor', 'codex', '--max-age', '1h'], true, 'codex');
    const plain = await home.json<QuotaJson>(['quota', '--no-scan', '--json', '--vendor', 'claude']);
    assert.equal('gate' in plain || 'freshness' in plain, false, 'a quota without a gate has a verdict');
  });
});

test('QF11: every gate fails closed when there is nothing to judge', async () => {
  await withHome(async (home) => {
    await seed(home, { vendor: 'codex', source: 'rollout', accountId: 'account', usedPercent: 1, observedAt: at(-minute) });
    for (const gate of [['--max-age', '1h'], ['--fail-over', '80'], ['--fail-on', 'critical']]) {
      const { document, codes, result } = await gated(home, ['--vendor', 'claude', ...gate], false, 'no reading');
      assert.deepEqual(codes, ['missing']);
      assert.match(result.stderr, saidLike('BW-06.a'));
      if (gate[0] === '--max-age') assert.deepEqual(document.freshness, { vendor: 'claude', newestObservedAt: null, maxAgeSeconds: 3_600, fresh: false });
      else assert.equal('freshness' in document, false);
    }
    // A reading whose reset has passed is not judged, so one that stands alone leaves nothing.
    await seed(home, { usedPercent: 99, observedAt: at(-3 * hour), resetsAt: at(-hour) });
    for (const gate of [['--fail-over', '80'], ['--fail-on', 'critical']]) {
      const { codes, result } = await gated(home, ['--vendor', 'claude', ...gate], false, 'a passed reset alone');
      assert.deepEqual(codes, ['missing']);
      assert.match(result.stderr, saidLike('BW-06.g'));
    }
  });
});

test('QF11: a reading more than five minutes in the future fails every gate', async () => {
  for (const [ahead, passes] of [[3 * minute, true], [8 * minute, false]] as const) {
    await withHome(async (home) => {
      await seed(home, { usedPercent: 1, observedAt: at(ahead) });
      for (const gate of [['--max-age', '1h'], ['--fail-over', '80']]) {
        const { codes, result, document } = await gated(home, ['--vendor', 'claude', ...gate], passes, `${ahead / minute} minutes ahead`);
        if (document.freshness) assert.equal(document.freshness.fresh, passes);
        if (passes) continue;
        assert.deepEqual(codes, ['inFuture']);
        assert.match(result.stderr, saidLike('BW-06.c'));
      }
    });
  }
});

test('QF11: --fail-over fails a limit at or over the percent and passes one under it', async () => {
  await withHome(async (home) => {
    await seed(home, { usedPercent: 80, observedAt: at(-hour) }, { usedPercent: 20, windowLabel: '5h', windowMinutes: 300, observedAt: at(-hour) });
    await gated(home, ['--vendor', 'claude', '--fail-over', '80.5'], true, 'under');
    await gated(home, ['--vendor', 'claude', '--fail-over', '100'], true, 'far under');
    const { document, result } = await gated(home, ['--vendor', 'claude', '--fail-over', '80'], false, 'at the percent');
    assert.deepEqual(document.gate?.reasons, [{ code: 'overPercent', windowLabel: '7d', scope: 'all-models', usedPercent: 80, severity: null }]);
    assert.match(result.stderr, saidLike('BW-06.d', { window: '7d', scope: 'all-models', percent: 80, limit: 80 }));
    const both = await gated(home, ['--vendor', 'claude', '--fail-over', '0'], false, 'both limits');
    assert.deepEqual(both.document.gate?.reasons.map((reason) => reason.windowLabel).sort(), ['5h', '7d']);
    assert.ok(both.result.stderr.includes('; '), 'the reasons do not stand on one line, joined');
    // The verdict comes after the usual output in every format.
    const table = await home.run(['quota', '--no-scan', '--vendor', 'claude', '--fail-over', '80']);
    assert.equal(table.status, 2);
    assert.match(table.stdout, /^Vendor[\s\S]*\nreceipt r-[0-9a-f]{24}\n$/);
    assert.equal(table.stderr.trimEnd().split('\n').length, 1, table.stderr);
    const csv = await home.run(['quota', '--no-scan', '--vendor', 'claude', '--csv', '--fail-over', '80']);
    assert.equal(csv.status, 2);
    assert.equal(csv.stdout.trimEnd().split('\r\n').length, 3);
  });
});

test('QF11: what is judged is the newest reading of each limit, whatever --since says', async () => {
  await withHome(async (home) => {
    // The older reading was over the percent, the newest is not.
    await seed(home, { usedPercent: 95, observedAt: at(-2 * hour) }, { usedPercent: 10, observedAt: at(-hour) });
    await gated(home, ['--vendor', 'claude', '--fail-over', '80'], true, 'an older reading');
    await gated(home, ['--vendor', 'claude', '--fail-over', '80', '--since', '1w'], true, 'an older reading in the history');
    // The newest reading of this limit is older than --since.
    await seed(home, { usedPercent: 90, windowLabel: '30d', windowMinutes: 43_200, observedAt: at(-3 * day) });
    const { document } = await gated(home, ['--vendor', 'claude', '--fail-over', '80', '--since', '1d'], false, 'a reading before --since');
    assert.deepEqual(document.gate?.reasons.map((reason) => reason.windowLabel), ['30d']);
    // A reading whose reset has passed is not judged; the others still are.
    await seed(home, { usedPercent: 99, windowLabel: '30d', windowMinutes: 43_200, observedAt: at(-2 * hour), resetsAt: at(-hour) });
    await gated(home, ['--vendor', 'claude', '--fail-over', '80'], true, 'a passed reset');
  });
});

test('QF11: a reading without a reset is judged until it is older than its window, or 7 days when that is not known', async () => {
  const cases: Array<[string, SeedReading, 'overPercent' | 'missing']> = [
    ['5h, 4 hours old', { usedPercent: 90, windowLabel: '5h', windowMinutes: 300, resetsAt: null, observedAt: at(-4 * hour) }, 'overPercent'],
    ['5h, 6 hours old', { usedPercent: 90, windowLabel: '5h', windowMinutes: 300, resetsAt: null, observedAt: at(-6 * hour) }, 'missing'],
    ['no window, 6 days old', { usedPercent: 90, windowLabel: 'monthly_all', windowMinutes: null, resetsAt: null, observedAt: at(-6 * day) }, 'overPercent'],
    ['no window, 8 days old', { usedPercent: 90, windowLabel: 'monthly_all', windowMinutes: null, resetsAt: null, observedAt: at(-8 * day) }, 'missing'],
  ];
  for (const [label, reading, code] of cases) {
    await withHome(async (home) => {
      await seed(home, reading);
      assert.deepEqual((await gated(home, ['--vendor', 'claude', '--fail-over', '80'], false, label)).codes, [code], label);
    });
  }
});

test('QF11: --account, --machine and --model narrow what is judged', async () => {
  await withHome(async (home) => {
    const codex = { vendor: 'codex', source: 'rollout', windowLabel: '5h', windowMinutes: 300 } as const;
    await seed(home, { ...codex, accountId: 'account-a', scope: 'gpt-a', usedPercent: 90, observedAt: at(-hour) },
      { ...codex, accountId: 'account-b', scope: 'gpt-b', usedPercent: 10, observedAt: at(-hour) });
    const gate = ['--vendor', 'codex', '--fail-over', '80'];
    assert.deepEqual((await gated(home, gate, false, 'all')).document.gate?.reasons.map((reason) => reason.scope), ['gpt-a']);
    await gated(home, [...gate, '--model', 'gpt-b'], true, '--model');
    await gated(home, [...gate, '--account', 'account-b'], true, '--account');
    assert.deepEqual((await gated(home, [...gate, '--machine', 'another-machine'], false, '--machine')).codes, ['missing']);
  });
});

test('QF11: --fail-on fails a severity at or over the one given, an unknown one, and a limit without one', needsStandIn, async () => {
  const cases: Array<[string | null, 'warning' | 'critical', GateReason['code'] | null]> = [
    ['normal', 'warning', null], ['normal', 'critical', null], ['warning', 'warning', 'overSeverity'], ['warning', 'critical', null],
    ['critical', 'warning', 'overSeverity'], ['critical', 'critical', 'overSeverity'], ['elevated', 'critical', 'overSeverity'], ['Normal', 'warning', 'overSeverity'],
    [null, 'warning', 'noSeverity'], [null, 'critical', 'noSeverity'],
  ];
  await withHome(async (home) => {
    // The first-run notice goes to standard error too, and is not what this test is about.
    await mkdir(home.store, { recursive: true });
    await writeFile(path.join(home.store, '.first-run-notice'), 'shown\n');
    for (const [severity, threshold, code] of cases) {
      const label = `${severity} against ${threshold}`;
      await home.standIn.plan({ stdout: lines(eventsWith([limit('session'), limit('weekly_scoped', { scope: modelScope('Fable'), severity, percent: 81 })])) });
      const starts = (await home.standIn.starts()).length;
      const { document, result } = await gated(home, ['--fetch', '--vendor', 'claude', '--fail-on', threshold], code === null, label);
      assert.equal((await home.standIn.starts()).length, starts + 1);
      assert.equal(document.fetch?.readings, 2);
      if (code === null) continue;
      assert.deepEqual(document.gate?.reasons, [{ code, windowLabel: '7d', scope: 'Fable', usedPercent: 81, severity }], label);
      assert.match(result.stderr, code === 'noSeverity' ? saidLike('BW-06.f', { window: '7d', scope: 'Fable' })
        : saidLike('BW-06.e', { window: '7d', scope: 'Fable', severity: String(severity), limit: threshold }));
    }
  });
});

test('QF11: a newer status line reading has no severity, so --fail-on fails closed on it', async () => {
  await withHome(async (home) => {
    await seed(home, { usedPercent: 1, source: 'claudeUsage', severity: 'normal', observedAt: at(-hour) });
    await gated(home, ['--vendor', 'claude', '--fail-on', 'critical'], true, 'the fetched reading');
    await seed(home, { usedPercent: 2, observedAt: at(-minute) });
    const { document } = await gated(home, ['--vendor', 'claude', '--fail-on', 'critical'], false, 'a newer one without severity');
    assert.deepEqual(document.gate?.reasons, [{ code: 'noSeverity', windowLabel: '7d', scope: 'all-models', usedPercent: 2, severity: null }]);
  });
});

test('QF11: gates combine and every reason is listed', async () => {
  await withHome(async (home) => {
    await seed(home, { usedPercent: 90, observedAt: at(-3 * hour) });
    const { codes, result } = await gated(home, ['--vendor', 'claude', '--max-age', '1h', '--fail-over', '80', '--fail-on', 'warning'], false, 'three gates');
    assert.deepEqual([...codes].sort(), ['noSeverity', 'overPercent', 'stale']);
    for (const id of ['BW-06.b', 'BW-06.d', 'BW-06.f'] as const) assert.match(result.stderr, saidLike(id));
    assert.equal(result.stderr.split('; ').length >= 3, true, result.stderr);
  });
});

test('QF11: a gate without --vendor, a bad value and a vendor that has no such thing are usage errors, exit 1', async () => {
  await withHome(async (home) => {
    await seed(home, { usedPercent: 1, observedAt: at(-minute) });
    const cases: Array<[string[], WordId, Record<string, string>?]> = [
      [['--max-age', '1h'], 'BW-05.n'], [['--fail-over', '80'], 'BW-05.n'], [['--fail-on', 'warning'], 'BW-05.n'],
      ...['0m', '5', '2w', '1.5h', 'h', 'soon'].map((value): [string[], WordId, Record<string, string>] => [['--vendor', 'claude', '--max-age', value], 'BW-05.p', { value }]),
      ...['101', '100.5', 'most'].map((value): [string[], WordId, Record<string, string>] => [['--vendor', 'claude', '--fail-over', value], 'BW-05.q', { value }]),
      ...['warn', 'info', 'error', 'normal'].map((value): [string[], WordId, Record<string, string>] => [['--vendor', 'claude', '--fail-on', value], 'BW-05.r', { value }]),
      [['--vendor', 'codex', '--fail-on', 'warning'], 'BW-05.o'],
      [['--vendor', 'cursor', '--fail-on', 'warning'], 'BW-05.t'], [['--vendor', 'cursor', '--fail-over', '80'], 'BW-05.t'], [['--vendor', 'cursor', '--max-age', '1h'], 'BW-05.t'],
    ];
    for (const [args, id, values] of cases) {
      const result = await home.run(['quota', '--no-scan', ...args]);
      assert.ok(result.stderr.includes(said(id, values)), `${args.join(' ')}: ${result.stderr}`);
      assert.deepEqual([result.status, result.stdout], [1, ''], args.join(' '));
    }
    // The good form of the same options works.
    await gated(home, ['--vendor', 'claude', '--max-age', '1m', '--fail-over', '0.5'], false, 'the smallest values');
  });
});

// The program that reads the output has gone: its end of the pipe is closed before the command has started to write.
test('C6: a quota check that fails keeps its exit code and its reason when its reader has closed the pipe', async () => {
  await withHome(async (home) => {
    await seed(home, { usedPercent: 80, observedAt: at(-hour) });
    const seen: Array<[gate: string, status: number | null, signal: string | null, stderr: string]> = [];
    const expected: typeof seen = [];
    for (const [gate, reason] of [
      [['--fail-over', '80'], said('BW-06.d', { vendor: 'Claude', window: '7d', scope: 'all-models', percent: 80, limit: 80 })],
      [['--fail-on', 'critical'], said('BW-06.f', { window: '7d', scope: 'all-models' })],
    ] as const) {
      const args = ['quota', '--no-scan', '--vendor', 'claude', ...gate];
      const read = await home.run(args);
      assert.deepEqual([read.status, read.signal, read.stderr], [2, null, `${reason}\n`], `${gate[0]}, with a reader`);
      assert.match(read.stdout, /^Vendor/, `${gate[0]}, with a reader`);
      const unread = await home.run(args, { onStart: (child) => { child.stdout?.destroy(); } });
      assert.equal(unread.stdout, '', `${gate[0]}: the output was read`);
      expected.push([gate[0], read.status, read.signal, read.stderr]);
      seen.push([gate[0], unread.status, unread.signal, unread.stderr]);
    }
    // The reason alone on standard error: no stack trace and no word about the reader.
    assert.deepEqual(seen, expected);
  });
});

const receiptCount = (home: Home): Promise<number> => home.open((store) => store.database.all('SELECT id FROM receipts').length);

for (const verb of ['quota', 'report', 'rate', 'drift']) {
  test(`QF12: ${verb} --no-receipt gives the same figures, stores no receipt and says so`, async () => {
    await withHome(async (home) => {
      await home.json(['scan', '--json']);
      await seed(home, { usedPercent: 10, observedAt: at(-3 * hour) }, { usedPercent: 20, observedAt: at(-hour) });
      const base = [verb, '--no-scan'];
      const parsed = async (args: string[]): Promise<Record<string, unknown>> => ({ ...await home.json<Record<string, unknown>>(args), generatedAt: 'then' });
      const without = await parsed([...base, '--json', '--no-receipt']);
      assert.equal(without.receiptId, null);
      const table = await home.run([...base, '--no-receipt']);
      assert.equal(table.status, 0, table.stderr);
      assert.equal(table.stdout.trimEnd().split('\n').at(-1), words['BW-04.k']);
      assert.doesNotMatch(table.stdout + table.stderr, /receipt r-/);
      for (const format of ['--csv', '--ndjson']) {
        const printed = await home.run([...base, format, '--no-receipt']);
        assert.equal(printed.status, 0, printed.stderr);
        assert.ok(printed.stderr.split('\n').includes(words['BW-04.k']), printed.stderr);
        assert.doesNotMatch(printed.stdout + printed.stderr, /receipt r-/);
      }
      assert.equal(await receiptCount(home), 0, 'a receipt was stored');
      const usual = await parsed([...base, '--json']);
      assert.match(String(usual.receiptId), /^r-[0-9a-f]{24}$/);
      assert.equal(await receiptCount(home), 1, 'the usual run stored no receipt, so the count proves nothing');
      assert.deepEqual({ ...without, receiptId: usual.receiptId }, usual);
    }, { transcripts: true });
  });
}
