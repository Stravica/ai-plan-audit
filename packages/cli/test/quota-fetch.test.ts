// The headless plan reading, `quota --fetch`, through the real entry point (0.2.0, B1: QF1 to QF6, QF8 to QF10, QF13).
// The real Claude Code is never started: claude-stand-in.ts gives every run a path that holds a stand-in and nothing else.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import { acquireStoreLock, openStore, type Store, type StoreRecord } from '../../engine/src/store/index.js';
import { installRecordPath, type StatuslineInstallRecord } from '../../engine/src/statusline/index.js';
import {
  alive, eventsWith, farReset, limit, lines, makeStandIn, modelScope, needsStandIn, observed, pause, reportOf, sampleEvents, seedReading,
  until, withHome, type Home, type Json, type Plan, type QuotaJson, type QuotaJsonRow, type StandInEvent, type ToolResult,
} from './claude-stand-in.js';
import { said, words, type WordId } from './fetch-words.js';
import { sinkRequests } from './spawn-env.js';

const mebibyte = 1024 * 1024;
const fetchJson = ['quota', '--fetch', '--no-scan', '--vendor', 'claude', '--json'];
const fetchPlain = ['quota', '--fetch', '--no-scan', '--vendor', 'claude'];
const claudeArguments = ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode'];
const wholeReport = lines(sampleEvents());
const instant = (value: string | null | undefined): number => Date.parse(value ?? '');

// One fetch that must work: its document, after the stand-in was started once more.
async function fetched(home: Home, plan: Plan, args = fetchJson, env: NodeJS.ProcessEnv = {}): Promise<QuotaJson> {
  await home.standIn.plan(plan);
  const before = (await home.standIn.starts()).length;
  const document = await home.json<QuotaJson>(args, { env });
  assert.equal((await home.standIn.starts()).length, before + 1, 'quota --fetch did not start Claude Code once');
  return document;
}

const brief = (row: QuotaJsonRow): unknown[] => [row.windowLabel, row.windowMinutes, row.scope, row.usedPercent, row.severity, row.source];

test('QF1: quota --fetch starts Claude Code once, and quota without the option does not start it', needsStandIn, async () => {
  await withHome(async (home) => {
    await fetched(home, { stdout: wholeReport }, ['quota', '--fetch', '--json']);
    await home.json(['quota', '--json']);
    assert.equal((await home.standIn.starts()).length, 1, 'quota without --fetch started Claude Code');
  });
});

test('QF1: no other command, hook, daily send or update check starts Claude Code', needsStandIn, async () => {
  const requests: string[] = [];
  const feed = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ schema: 'aiplanaudit.release-feed.v1', version: '0.0.1',
      date: '2026-12-01', minNode: '22.15.0', notesUrl: 'https://aiplanaudit.app/', adapters: { claude: 'claude-2', codex: 'codex-2' } }));
  });
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  try {
    await withHome(async (home) => {
      // The stand-in can be found and started by its name on the very path the tool gets.
      const direct = spawnSync('claude', ['direct'], { env: { PATH: home.standIn.folder }, stdio: 'ignore' });
      assert.equal(direct.status, 0, String(direct.error));
      assert.equal((await home.standIn.starts()).length, 1, 'the stand-in does not record that it was started');
      const env = { DO_NOT_TRACK: undefined, AIPLANAUDIT_TEST_FEED_BASE_URL: `http://127.0.0.1:${(feed.address() as AddressInfo).port}` };
      const sentBefore = await sinkRequests();
      await mkdir(home.store, { recursive: true });
      const hook: StatuslineInstallRecord = { schema: 'aiplanaudit.statusline-install.v1', settingsPathHash: 'test', fileExisted: true, previousStatusLine: '{}',
        installedStatusLine: '{}', afterHash: 'test', previousCommand: '', hookCommand: 'aiplanaudit statusline' };
      await writeFile(installRecordPath(home.store), JSON.stringify(hook));
      const commands: Array<[string[], string?]> = [
        [['scan']], [['report']], [['rate']], [['drift']], [['doctor']], [['quota']], [['quota', '--json', '--vendor', 'claude']], [['export']],
        [['export', '--format', 'html']], [['sources']], [['prices']], [['version', '--check']], [['update']], [['telemetry', 'show']],
        [['help', 'quota']], [['quota', '--help']],
        [['statusline'], JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5, resets_at: 4_102_444_800 } } })],
      ];
      for (const [args, input] of commands) {
        const result = await home.run(args, { env, ...(input === undefined ? {} : { input }) });
        assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
        assert.equal((await home.standIn.starts()).length, 1, `${args.join(' ')} started Claude Code`);
        // Before the commands that ask for the file themselves.
        if (args[0] === 'drift') assert.ok(requests.length > 0, 'no daily update check ran, so this test did not cover it');
      }
      assert.ok(await sinkRequests() > sentBefore, 'no daily send ran, so this test did not cover it');
      assert.ok(await home.open((store) => store.quotaObservations().length > 0), 'the hook stored nothing, so this test did not cover it');
    }, { transcripts: true });
  } finally { await new Promise((resolve) => feed.close(resolve)); }
});

test('QF2: Claude Code is started with the exact arguments, without a shell, from a path with a space and a $ in it', needsStandIn, async () => {
  await withHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport });
    const result = await home.run(fetchJson, { env: { PASSED_ON_BY_THE_TEST: 'as it was' } });
    assert.equal(result.status, 0, `the fetch did not work: ${result.stderr}`);
    const [started, ...more] = await home.standIn.starts();
    assert.equal(more.length, 0);
    assert.deepEqual(started?.args, claudeArguments);
    assert.equal(started?.parent, result.pid, 'something stood between the tool and Claude Code');
    assert.equal(started?.env.PASSED_ON_BY_THE_TEST, 'as it was', 'the environment was not passed on');
    assert.equal(started?.env.CLAUDE_CONFIG_DIR, home.config, 'CLAUDE_CONFIG_DIR was not passed on');
    assert.equal(started?.env.HOME, home.root);
  }, { name: 'home with a space and a $HOME' });
});

test('QF2: Claude Code gets a closed standard input, never the one the tool has', needsStandIn, async () => {
  await withHome(async (home) => {
    // The tool's own input holds bytes and stays open for the whole run.
    await fetched(home, { stdout: wholeReport });
    const input = (await home.standIn.events()).find((event) => event.event === 'input');
    assert.deepEqual(input, { event: 'input', bytes: 0, ended: true });
  });
});

test('QF2: the working folder is the empty claude-usage in the default data folder, whatever --store and AIPLANAUDIT_HOME say', needsStandIn, async () => {
  await withHome(async (home) => {
    const working = path.join(await home.defaultFolder(), 'claude-usage');
    const other = path.join(home.root, 'other store');
    await fetched(home, { stdout: wholeReport }, [...fetchJson, '--store', other]);
    await fetched(home, { stdout: wholeReport });
    const starts = await home.standIn.starts();
    assert.equal(starts.length, 2);
    for (const started of starts) {
      assert.equal(started.folder, await realpath(working));
      assert.deepEqual(started.entries, [], 'the working folder was not empty');
    }
    assert.deepEqual(await readdir(working), []);
    for (const store of [other, home.store]) assert.equal((await readdir(store)).includes('claude-usage'), false, 'a working folder was made beside the chosen store');
    assert.equal((await openedReadings(other)).length, 2, '--store did not take the readings');
  });
});

async function openedReadings(folder: string): Promise<ReturnType<Store['quotaObservations']>> {
  const store = await openStore({ storeOverride: folder, readonly: true });
  try { return store.quotaObservations(); } finally { await store.close(); }
}

test('QF2: AIPLANAUDIT_CLAUDE names the program, an empty one counts as unset, and one that names nothing is claudeNotFound', needsStandIn, async () => {
  await withHome(async (home) => {
    const named = await makeStandIn(home.root, 'named $HOME folder', 'claude code');
    await named.plan({ stdout: wholeReport });
    await home.standIn.plan({ stdout: wholeReport });
    try {
      const result = await home.run(fetchJson, { env: { AIPLANAUDIT_CLAUDE: named.file } });
      assert.equal(result.status, 0, `the fetch did not work: ${result.stderr}`);
      assert.deepEqual([(await named.starts()).length, (await home.standIn.starts()).length], [1, 0]);
      assert.deepEqual((await named.starts())[0]?.args, claudeArguments);
      await fetched(home, { stdout: wholeReport }, fetchJson, { AIPLANAUDIT_CLAUDE: '' });
      const missing = await home.run(fetchPlain, { env: { AIPLANAUDIT_CLAUDE: path.join(home.root, 'nothing-here') } });
      assert.equal(missing.status, 4);
      assert.ok(missing.stderr.includes(words['BW-05.b']), missing.stderr);
      assert.deepEqual([(await named.starts()).length, (await home.standIn.starts()).length], [1, 1], 'the claude on the path was started instead');
    } finally { await named.endLeftovers(); }
  });
});

test('QF2: a start inside a running fetch is a usage error, so a hook that runs the fetch cannot loop', needsStandIn, async (context) => {
  await withHome(async (home) => {
    const document = await fetched(home, { stdout: wholeReport, runTool: ['quota', '--fetch', '--no-scan'] });
    assert.equal(document.fetch?.readings, 2);
    const inner = (await home.standIn.events()).find((event) => event.event === 'tool');
    assert.equal(inner?.status, 1);
    assert.equal(inner?.stdout, '');
    assert.ok(String(inner?.stderr).includes(words['BW-05.i']), String(inner?.stderr));
    const given = (await home.standIn.starts())[0]?.env ?? {};
    const set = new Set([...Object.keys(home.env), 'NODE_OPTIONS', 'AIPLANAUDIT_TEST_TELEMETRY_BASE_URL', 'AIPLANAUDIT_UPDATE_CHECK']);
    context.diagnostic(`variables Claude Code got and the test did not set: ${Object.keys(given).filter((name) => !set.has(name)).join(', ')}`);
  });
});

test("IS60: Claude Code gets none of the parent session's own variables, and every other variable as it is", needsStandIn, async () => {
  // Five names, and one made-up name for each of the four beginnings.
  const ofTheSession = ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH',
    'CLAUDE_CODE_SESSION_MADE_UP', 'CLAUDE_CODE_CHILD_MADE_UP', 'CLAUDE_CODE_BRIDGE_MADE_UP', 'CLAUDE_CODE_MESSAGING_MADE_UP'];
  await withHome(async (home) => {
    const others: Record<string, string> = { CLAUDE_CONFIG_DIR: home.config, HTTPS_PROXY: 'http://127.0.0.1:9/', CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/made-up', A_NAME_MADE_UP_BY_THE_TEST: 'a value, with = and $HOME in it' };
    await fetched(home, { stdout: wholeReport }, fetchJson, { ...others, ...Object.fromEntries(ofTheSession.map((name) => [name, `made-up ${name}`])) });
    const seen = (await home.standIn.starts())[0]?.env ?? {};
    assert.deepEqual(Object.fromEntries(Object.keys(others).map((name) => [name, seen[name]])), others, 'a variable that is not the session\'s was changed or left out');
    assert.ok(seen.AIPLANAUDIT_FETCH_RUNNING, 'the marker of a running fetch was left out');
    assert.deepEqual(ofTheSession.filter((name) => name in seen), [], 'Claude Code got variables of the session that started the fetch');
  });
});

test('QF2: the fetch runs before the scan and holds no store lock while Claude Code runs', needsStandIn, async () => {
  await withHome(async (home) => {
    await fetched(home, { stdout: wholeReport, runTool: ['scan', '--json', '--vendor', 'claude'] }, ['quota', '--fetch', '--json', '--vendor', 'claude']);
    const inner = (await home.standIn.events()).find((event) => event.event === 'tool');
    assert.equal(inner?.status, 0, `a scan could not run beside Claude Code: ${String(inner?.stderr)}`);
    const added = (JSON.parse(String(inner?.stdout)) as { vendors: Array<{ recordsAdded: number }> }).vendors[0]?.recordsAdded;
    assert.equal(added, 4, 'the scan of quota had already run when Claude Code was started');
  }, { transcripts: true });
});

test('QF2: on a first run the notice is shown before Claude Code is started, with --no-scan too', needsStandIn, async () => {
  await withHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport, waitForFile: path.join(home.root, 'go') });
    let shownBefore = '';
    const result = await home.run(fetchJson, { onStart: async (child, output) => {
      await until(async () => (await home.standIn.starts()).length > 0 || child.exitCode !== null, 10_000);
      await pause(200);
      shownBefore = output().stderr;
      await writeFile(path.join(home.root, 'go'), '');
    } });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(shownBefore.includes('AI Plan Audit reads local usage files written by supported coding tools.\n'), 'no notice before Claude Code was started');
  });
});

const sampleRows = [
  ['7d', 10_080, 'all-models', 12, 'normal', 'claudeUsage'],
  ['7d', 10_080, 'Fable', 12, 'normal', 'claudeUsage'],
];
const sorted = (rows: unknown[]): string[] => rows.map((row) => JSON.stringify(row)).sort();

test('QF3: the recorded sample gives one row for each limit in quota --json, with the fetch part beside them', needsStandIn, async () => {
  await withHome(async (home) => {
    const before = Date.now();
    const document = await fetched(home, { stdout: wholeReport });
    const after = Date.now();
    assert.equal(document.schema, 'aiplanaudit.quota.v1');
    const rows = observed(document);
    assert.deepEqual(sorted(rows.map(brief)), sorted(sampleRows));
    const printed = (await home.standIn.events()).find((event) => event.event === 'printed');
    for (const row of rows) {
      assert.equal(row.vendor, 'claude');
      assert.equal(row.accountId, null);
      assert.equal(instant(row.resetsAt), instant(farReset));
      assert.equal(row.resetSinceObserved, false);
      assert.equal(row.observedAt, document.fetch?.observedAt);
    }
    assert.deepEqual(document.fetch, { source: 'claudeUsage', observedAt: rows[0]?.observedAt, readings: 2 });
    // The time the output ended, never the start of the call.
    assert.ok(instant(document.fetch?.observedAt) >= before && instant(document.fetch?.observedAt) <= after);
    assert.ok(instant(document.fetch?.observedAt) >= Number(printed?.at) - 50, 'observedAt is earlier than the end of the output');
    assert.equal('gate' in document || 'freshness' in document, false);
    assert.match(String(document.receiptId), /^r-[0-9a-f]{24}$/);
    // The readings are stored: a later quota shows them without starting anything and without a fetch part.
    const later = await home.json<QuotaJson>(['quota', '--no-scan', '--vendor', 'claude', '--json']);
    assert.deepEqual(sorted(observed(later)), sorted(rows));
    assert.equal('fetch' in later, false);
  });
});

test('QF3: the CSV carries scope, severity and source at its end, and NDJSON the same rows', needsStandIn, async () => {
  await withHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport });
    const csv = await home.run([...fetchPlain, '--csv']);
    assert.equal(csv.status, 0, `the fetch did not work: ${csv.stderr}`);
    const [header, ...rows] = csv.stdout.trimEnd().split('\r\n').map((line) => line.split(','));
    assert.deepEqual(header, ['kind', 'vendor', 'windowLabel', 'windowMinutes', 'usedPercent', 'resetsAt', 'observedAt', 'resetSinceObserved', 'scope', 'severity', 'source']);
    assert.deepEqual(sorted(rows.map((row) => [row[1], row[2], row[3], row[4], row[8], row[9], row[10]])), sorted([
      ['claude', '7d', '10080', '12', 'all-models', 'normal', 'claudeUsage'], ['claude', '7d', '10080', '12', 'Fable', 'normal', 'claudeUsage'],
    ]));
    for (const row of rows) assert.equal(instant(row[5]), instant(farReset));
    const ndjson = await home.run([...fetchPlain, '--ndjson']);
    assert.equal(ndjson.status, 0, ndjson.stderr);
    assert.deepEqual(sorted(ndjson.stdout.trimEnd().split('\n').map((line) => brief(JSON.parse(line) as QuotaJsonRow))), sorted(sampleRows));
  });
});

// The printed table as cells; two spaces or more stand between columns.
const cells = (line: string): string[] => line.trimEnd().split(/\s{2,}/);

test('QF3: the table has a Scope column after Window, and its State names any severity but normal', needsStandIn, async () => {
  await withHome(async (home) => {
    await home.standIn.plan({ stdout: lines(eventsWith([
      limit('weekly_all'), limit('weekly_scoped', { scope: modelScope('Fable'), severity: 'warning', percent: 81 }),
      limit('session', { resets_at: '2020-01-01T00:00:00+00:00', severity: 'critical', percent: 97 }),
    ])) });
    const table = await home.run(fetchPlain);
    assert.equal(table.status, 0, `the fetch did not work: ${table.stderr}`);
    const printed = table.stdout.split('\n').map(cells);
    assert.deepEqual(printed[0], ['Vendor', 'Window', 'Scope', 'Used %', 'Resets at', 'Observed at', 'State']);
    const row = (scope: string, window: string): string[] => printed.find((line) => line[1] === window && line[2] === scope) ?? [];
    assert.deepEqual([row('all-models', '7d')[3], row('all-models', '7d')[6]], ['12', undefined]);
    assert.deepEqual([row('Fable', '7d')[3], row('Fable', '7d')[6]], ['81', 'warning']);
    assert.equal(row('all-models', '5h')[3], '97');
    // Two states stand together, joined with a comma, in an order no ruling gives.
    assert.deepEqual(row('all-models', '5h')[6]?.split(', ').sort(), ['critical', 'reset since observed']);
  });
});

test('QF3: the report is found wherever its event stands, between other events and lines that are not JSON', needsStandIn, async () => {
  await withHome(async (home) => {
    const [init, assistant, result] = sampleEvents();
    const second = eventsWith([limit('weekly_all', { percent: 99 })])[1];
    const stdout = ['not JSON at all', '', '{"broken":', 'null', '42', '["usage_report"]',
      JSON.stringify({ type: 'system', subtype: 'hook_started' }), JSON.stringify({ type: 'system', subtype: 'hook_response', output: 'usage_report' }),
      JSON.stringify(result), JSON.stringify({ ...assistant, type: 'a type of its own' }), JSON.stringify(init), JSON.stringify(second), 'the last line has no end'].join('\n');
    const document = await fetched(home, { stdout });
    assert.deepEqual(sorted(observed(document).map(brief)), sorted(sampleRows), 'the first event with a report did not count');
    // A run that used a model is kept: the reading is true.
    const turned = sampleEvents();
    Object.assign(turned[2] ?? {}, { num_turns: 3 });
    assert.equal((await fetched(home, { stdout: lines(turned) })).fetch?.readings, 2);
  });
});

test('QF3: a session limit without a reset is stored and shown', needsStandIn, async () => {
  await withHome(async (home) => {
    for (const [index, session] of [limit('session', { resets_at: null, percent: 3 }), limit('session', { resets_at: undefined, percent: 4 })].entries()) {
      const document = await fetched(home, { stdout: lines(eventsWith([session, limit('weekly_all')])) });
      const row = observed(document).find((item) => item.windowLabel === '5h');
      assert.deepEqual(row && [...brief(row), row.resetsAt], ['5h', 300, 'all-models', 3 + index, 'normal', 'claudeUsage', null]);
    }
    const table = await home.run(['quota', '--no-scan', '--vendor', 'claude']);
    assert.equal(cells(table.stdout.split('\n').find((line) => /\b5h\b/.test(line)) ?? '')[4], 'gap');
  });
});

test('QF3: whatever stands as the time the credential ends, the readings are stored and the time is not printed', needsStandIn, async () => {
  await withHome(async (home) => {
    // Beside each value, the texts that would show it: as it was given, or as the same time in UTC.
    const cases: Array<[value: unknown, traces: string[]]> = [
      ['2099-06-01T02:00:00+02:00', ['2099-06-01', String(Date.parse('2099-06-01T00:00:00Z') / 1000)]], [undefined, []], [null, []],
      ['soon', ['soon']], [{ at: 1 }, ['"at":1']],
    ];
    for (const [index, [value, traces]] of cases.entries()) {
      const events = sampleEvents();
      Object.assign(events[2] ?? {}, { credential_expires_at: value });
      const document = await fetched(home, { stdout: lines(events) });
      const label = `credential_expires_at ${JSON.stringify(value)}`;
      assert.deepEqual(sorted(observed(document).map(brief)), sorted(sampleRows), label);
      assert.equal((await openedReadings(home.store)).length, 2 * (index + 1), `${label}: the two readings were not stored`);
      assert.deepEqual(document.fetch, { source: 'claudeUsage', observedAt: observed(document)[0]?.observedAt, readings: 2 }, label);
      const printed = JSON.stringify(document);
      assert.deepEqual(traces.filter((trace) => printed.includes(trace)), [], label);
    }
  });
});

test('QF3: the fallback driver stores fetched readings', needsStandIn, async () => {
  await withHome(async (home) => {
    const document = await fetched(home, { stdout: wholeReport }, fetchJson, { AIPLANAUDIT_FORCE_WASM: '1' });
    assert.deepEqual(sorted(observed(document).map(brief)), sorted(sampleRows));
    assert.equal((await openedReadings(home.store)).length, 2);
  });
});

test('QF4: an unknown kind keeps its own name, no minutes and its scope as read, and two of them stand side by side', needsStandIn, async () => {
  await withHome(async (home) => {
    const document = await fetched(home, { stdout: lines(eventsWith([
      limit('daily_all', { percent: 97 }), limit('monthly_all', { percent: 12 }), limit('monthly_scoped', { scope: modelScope('Fable') }),
      limit('hourly_all', { scope: { model: null, surface: 'web' } }),
    ])) });
    assert.deepEqual(sorted(observed(document).map(brief)), sorted([
      ['daily_all', null, 'not stated', 97, 'normal', 'claudeUsage'], ['monthly_all', null, 'not stated', 12, 'normal', 'claudeUsage'],
      ['monthly_scoped', null, 'Fable', 12, 'normal', 'claudeUsage'], ['hourly_all', null, 'not stated / web', 12, 'normal', 'claudeUsage'],
    ]));
    const later = await home.json<QuotaJson>(['quota', '--no-scan', '--vendor', 'claude', '--json']);
    assert.equal(observed(later).length, 4, 'one unknown kind hid another');
  });
});

test('QF4: doctor names every unknown kind read in the last 30 days in one finding of severity info', needsStandIn, async () => {
  interface Doctor { findings: Array<{ kind: string; severity: string; detail: string }> }
  const findings = async (home: Home): Promise<Doctor['findings']> => {
    const result = await home.run(['doctor', '--json'], { env: { AIPLANAUDIT_UPDATE_CHECK: 'off' } });
    return (JSON.parse(result.stdout) as Doctor).findings.filter((finding) => finding.kind === 'unknownClaudeLimit');
  };
  await withHome(async (home) => {
    await fetched(home, { stdout: lines(eventsWith([limit('session'), limit('weekly_all'), limit('weekly_scoped', { scope: modelScope('Fable') })])) });
    assert.deepEqual(await findings(home), [], 'the known kinds gave a finding');
    await home.open((store) => { seedReading(store, makeQuotaObservation, { windowLabel: 'yearly_all', windowMinutes: null, usedPercent: 1, scope: 'not stated',
      source: 'claudeUsage', observedAt: new Date(Date.now() - 31 * 86_400_000).toISOString() }); });
    assert.deepEqual(await findings(home), [], 'a kind last read 31 days ago gave a finding');
    await fetched(home, { stdout: lines(eventsWith([limit('daily_all'), limit('monthly_all')])) });
    const [finding, ...more] = await findings(home);
    assert.equal(more.length, 0, 'more than one finding');
    assert.equal(finding?.severity, 'info');
    assert.match(finding?.detail ?? '', /daily_all/);
    assert.match(finding?.detail ?? '', /monthly_all/);
    assert.doesNotMatch(finding?.detail ?? '', /yearly_all/);
  });
});

test('QF4: severity is stored and shown as read, and one that is missing or null is none', needsStandIn, async () => {
  await withHome(async (home) => {
    const document = await fetched(home, { stdout: lines(eventsWith([
      limit('session', { severity: 'elevated' }), limit('weekly_all', { severity: null }), limit('weekly_scoped', { severity: undefined, scope: modelScope('Fable') }),
      limit('monthly_all', { severity: '\u{1F6A6}'.repeat(64) }),
    ])) });
    assert.deepEqual(sorted(observed(document).map((row) => [row.windowLabel, row.scope, row.severity])), sorted([
      ['5h', 'all-models', 'elevated'], ['7d', 'all-models', null], ['7d', 'Fable', null], ['monthly_all', 'not stated', '\u{1F6A6}'.repeat(64)],
    ]));
    const table = (await home.run(['quota', '--no-scan', '--vendor', 'claude'])).stdout.split('\n').map(cells);
    assert.equal(table.find((line) => line[1] === '5h')?.[6], 'elevated');
    assert.equal(table.find((line) => line[2] === 'Fable')?.[6], undefined);
  });
});

test('QF4: a surface and an unknown key are added to the scope, and a null one is not', needsStandIn, async () => {
  const cases: Array<[Json, string, string]> = [
    [limit('weekly_all', { scope: { model: null, surface: 'desktop' } }), '7d', 'all-models / desktop'],
    [limit('weekly_all', { scope: { model: null, surface: null, region: 'eu' } }), '7d', 'all-models / other'],
    [limit('weekly_all', { scope: { model: null, surface: null, region: null } }), '7d', 'all-models'],
    [limit('session', { scope: { region: 'eu' } }), '5h', 'all-models / other'],
    [limit('weekly_scoped', { scope: modelScope('Fable', { surface: 'desktop' }) }), '7d', 'Fable / desktop'],
    [limit('weekly_scoped', { scope: modelScope('Fable', { region: 'eu', tier: 2 }) }), '7d', 'Fable / other'],
    [limit('weekly_scoped', { scope: { model: { display_name: 'Fable', id: 'inside the model' }, surface: null } }), '7d', 'Fable'],
    [limit('weekly_scoped', { scope: modelScope('Fable', { surface: 'desktop', region: 'eu' }) }), '7d', 'Fable / desktop / other'],
  ];
  for (const [value, label, scope] of cases) {
    await withHome(async (home) => {
      const rows = observed(await fetched(home, { stdout: lines(eventsWith([value])) }));
      assert.deepEqual(rows.map((row) => [row.windowLabel, row.scope]), [[label, scope]], JSON.stringify(value.scope));
    });
  }
});

test('QF4: a fraction in the percent and a percent over 100 are kept as read', needsStandIn, async () => {
  await withHome(async (home) => {
    const document = await fetched(home, { stdout: lines(eventsWith([
      limit('session', { percent: 12.75 }), limit('weekly_all', { percent: 130.5 }), limit('weekly_scoped', { percent: 0, scope: modelScope('Fable') }),
    ])) });
    assert.deepEqual(sorted(observed(document).map((row) => [row.windowLabel, row.scope, row.usedPercent])),
      sorted([['5h', 'all-models', 12.75], ['7d', 'all-models', 130.5], ['7d', 'Fable', 0]]));
  });
});

// A home whose store already holds a reading, a receipt and nothing of the transcripts, so a scan or a write would show.
async function withFilledHome(body: (home: Home) => Promise<void>): Promise<void> {
  await withHome(async (home) => {
    await home.open((store) => {
      seedReading(store, makeQuotaObservation, { usedPercent: 5, observedAt: new Date(Date.now() - 3_600_000).toISOString() });
      store.putReceipt({ id: 'r-before', inputsHash: 'before', body: '{"schema":"aiplanaudit.receipt.v1"}', createdAt: '2026-01-01T00:00:00.000Z' });
    });
    await writeFile(path.join(home.store, '.first-run-notice'), 'shown\n');
    await body(home);
  }, { transcripts: true });
}

const mark = 'MARK-OF-THE-STAND-IN';
interface Failure { code: string; exit: number; words: string; claudeExitCode?: number | null; started: number }

// Runs one failing fetch as text and as JSON and checks all it may and may not do. It scans, unless the fetch fails first.
async function assertFails(home: Home, failure: Failure, label: string, env: NodeJS.ProcessEnv = {}, options: string[] = []): Promise<ToolResult[]> {
  const before = await home.tables();
  const results: ToolResult[] = [];
  for (const format of [[], ['--json']]) {
    const starts = (await home.standIn.starts()).length;
    const result = await home.run(['quota', '--fetch', ...options, ...format], { env });
    results.push(result);
    assert.equal(result.status, failure.exit, `${label}: ${failure.code} exits ${failure.exit}: ${result.stderr}`);
    assert.equal((await home.standIn.starts()).length, starts + failure.started, `${label}: Claude Code was started another number of times`);
    if (format.length > 0) {
      assert.deepEqual(JSON.parse(result.stdout), { schema: 'aiplanaudit.quotaFetchError.v1', code: failure.code, message: failure.words,
        ...(failure.claudeExitCode === undefined ? {} : { claudeExitCode: failure.claudeExitCode }) }, label);
      assert.equal(result.stdout.trimEnd().includes('\n'), false, `${label}: more than one document`);
    } else {
      assert.equal(result.stdout, '', `${label}: standard output is not empty`);
      assert.ok(result.stderr.includes(failure.words), `${label}: ${result.stderr}`);
    }
    for (const stream of [result.stdout, result.stderr]) assert.equal(stream.includes(mark), false, `${label}: what Claude Code printed was repeated`);
  }
  assert.deepEqual(await home.tables(), before, `${label}: the store changed`);
  return results;
}

const unreadable: Failure = { code: 'reportUnreadable', exit: 9, words: words['BW-05.h'], started: 1 };
const marked = (events: Json[]): string => lines([...events, { type: 'result', result: mark, session_id: mark }]);

test('QF5: folderUnusable, exit 3, for a working folder that is a link, holds a file or cannot be made', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport });
    const data = await home.defaultFolder();
    const working = path.join(data, 'claude-usage');
    const failure: Failure = { code: 'folderUnusable', exit: 3, words: said('BW-05.a', { folder: working }), started: 0 };
    await mkdir(path.join(home.root, 'elsewhere'));
    await mkdir(data, { recursive: true });
    await symlink(path.join(home.root, 'elsewhere'), working);
    await assertFails(home, failure, 'a link');
    await rm(working);
    await mkdir(working);
    await writeFile(path.join(working, 'CLAUDE.md'), 'not ours');
    await assertFails(home, failure, 'a folder with a file in it');
    // The folder is judged before the program is looked for.
    await assertFails(home, failure, 'a folder with a file in it and no program', { PATH: path.join(home.root, 'elsewhere') });
    assert.equal(await readFile(path.join(working, 'CLAUDE.md'), 'utf8'), 'not ours');
    await rm(path.join(working, 'CLAUDE.md'));
    await rm(working, { recursive: true });
    await writeFile(working, 'a file');
    await assertFails(home, failure, 'a file in its place');
    await rm(working);
    await rm(data, { recursive: true });
    await writeFile(data, 'a file');
    await assertFails(home, failure, 'a data folder that cannot be made');
    await rm(data);
    assert.equal((await fetched(home, { stdout: wholeReport })).fetch?.readings, 2, 'the good case does not work either');
  });
});

test('QF5: claudeNotFound, exit 4, for a program that is missing or cannot be started', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    const empty = path.join(home.root, 'empty');
    await mkdir(empty);
    const failure: Failure = { code: 'claudeNotFound', exit: 4, words: words['BW-05.b'], started: 0 };
    await assertFails(home, failure, 'an empty path', { PATH: empty });
    await assertFails(home, failure, 'a name that is not there', { AIPLANAUDIT_CLAUDE: path.join(empty, 'claude') });
    await assertFails(home, failure, 'a folder', { AIPLANAUDIT_CLAUDE: empty });
    await writeFile(path.join(empty, 'claude'), '#!/bin/sh\n');
    await chmod(path.join(empty, 'claude'), 0o644);
    await assertFails(home, failure, 'a file that may not be run', { AIPLANAUDIT_CLAUDE: path.join(empty, 'claude') });
  });
});

test('QF5: on Windows a claude.cmd alone is claudeNotFound',
  process.platform === 'win32' ? {} : { skip: 'claude.cmd is looked for on Windows only' }, async () => {
    await withHome(async (home) => {
      const folder = path.join(home.root, 'cmd-only');
      await mkdir(folder);
      await writeFile(path.join(folder, 'claude.cmd'), '@echo off\r\n');
      const result = await home.run(fetchPlain, { env: { PATH: folder } });
      assert.equal(result.status, 4, result.stderr);
      assert.ok(result.stderr.includes(words['BW-05.b']), result.stderr);
    });
  });

test('QF5: claudeFailed, exit 6, for another exit than 0 or a signal, even with a whole report', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport, stderr: mark, exitCode: 3 });
    await assertFails(home, { code: 'claudeFailed', exit: 6, words: said('BW-05.d', { exitCode: 3 }), claudeExitCode: 3, started: 1 }, 'exit 3 with a report');
    await home.standIn.plan({ stdout: mark, stderr: mark, exitCode: 1 });
    await assertFails(home, { code: 'claudeFailed', exit: 6, words: said('BW-05.d', { exitCode: 1 }), claudeExitCode: 1, started: 1 }, 'exit 1 without one');
    await home.standIn.plan({ stdout: wholeReport, signal: 'SIGKILL' });
    await assertFails(home, { code: 'claudeFailed', exit: 6, words: said('BW-05.e', { signal: 'SIGKILL' }), claudeExitCode: null, started: 1 }, 'a signal with a report');
  });
});

test('QF5: noUsageReport, exit 7, when no event carries a report at its top level', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    const [init, assistant, result] = sampleEvents();
    const without = { ...assistant };
    Reflect.deleteProperty(without, 'usage_report');
    const outputs: Array<[string, string]> = [
      ['no output', ''],
      ['no report', lines([init, { ...without, message: `Current week (all models): 12% used ${mark}` }, result])],
      ['a report below the top level', lines([init, { ...without, message: { usage_report: assistant?.usage_report, text: mark } }, result])],
      ['words alone', `usage_report ${mark}\n`],
    ];
    for (const [label, stdout] of outputs) {
      await home.standIn.plan({ stdout, stderr: mark });
      await assertFails(home, { code: 'noUsageReport', exit: 7, words: words['BW-05.f'], started: 1 }, label);
    }
  });
});

test('QF5: noLimits, exit 8, when the limits are missing, not a list or empty', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    for (const limits of [[], undefined, null, { weekly_all: limit('weekly_all') }, mark]) {
      await home.standIn.plan({ stdout: marked(eventsWith(limits)), stderr: mark });
      await assertFails(home, { code: 'noLimits', exit: 8, words: words['BW-05.g'], started: 1 }, JSON.stringify(limits) ?? 'missing');
    }
    const events = sampleEvents();
    Reflect.deleteProperty(reportOf(events), 'rate_limits');
    await home.standIn.plan({ stdout: marked(events) });
    await assertFails(home, { code: 'noLimits', exit: 8, words: words['BW-05.g'], started: 1 }, 'no rate_limits');
  });
});

// One limit that must be refused, standing after two good ones.
const refusals: Array<[string, Array<[string, unknown]>]> = [
  ['a kind that is not text of 1 to 64 plain characters', [
    ['missing', limit('x', { kind: undefined })], ['null', limit('x', { kind: null })], ['a number', limit('x', { kind: 7 })], ['empty', limit('')],
    ['65 characters', limit('k'.repeat(65))], ['65 code points', limit('\u{1F6A6}'.repeat(65))], ['a line break', limit(`k\n${mark}`)], ['a C1 control', limit('k\u0085')],
    ['delete', limit('k\u007f')], ['a line separator', limit('k\u2028')], ['a mark that turns text round', limit('k\u202e')], ['an isolate', limit('k\u2066')],
  ]],
  ['a model name that is not such text', [
    ['empty', limit('weekly_scoped', { scope: modelScope('') })], ['a number', limit('weekly_scoped', { scope: modelScope(5) })],
    ['65 characters', limit('weekly_scoped', { scope: modelScope('m'.repeat(65)) })], ['a control', limit('weekly_scoped', { scope: modelScope('m\u001b[31m') })],
    ['in an unknown kind', limit('monthly_scoped', { scope: modelScope('m\t') })],
  ]],
  ['a surface that is not such text', [
    ['empty', limit('session', { scope: { model: null, surface: '' } })], ['a number', limit('session', { scope: { model: null, surface: 5 } })],
    ['65 characters', limit('session', { scope: { model: null, surface: 's'.repeat(65) } })], ['a control', limit('session', { scope: { model: null, surface: 's\r' } })],
  ]],
  ['a severity that is not such text', [
    ['empty', limit('session', { severity: '' })], ['a number', limit('session', { severity: 2 })], ['65 characters', limit('session', { severity: 's'.repeat(65) })],
    ['a control', limit('session', { severity: 'normal\u0000' })],
  ]],
  ['a percent that is not a finite number of 0 or more', [
    ['missing', limit('session', { percent: undefined })], ['null', limit('session', { percent: null })], ['text', limit('session', { percent: '12' })],
    ['below 0', limit('session', { percent: -0.5 })], ['not finite', limit('session', { percent: 'INFINITE' })],
  ]],
  ['a reset that is not a time with a zone', [
    ['a number', limit('session', { resets_at: 4_102_444_800 })], ['no zone', limit('session', { resets_at: '2100-01-08T00:00:00' })],
    ['words', limit('session', { resets_at: 'tomorrow' })], ['empty', limit('session', { resets_at: '' })], ['no such time', limit('session', { resets_at: '2100-13-40T00:00:00Z' })],
  ]],
  ['two limits that are one', [
    ['the week twice', limit('weekly_all', { percent: 40 })], ['one model twice', limit('weekly_scoped', { percent: 40, scope: modelScope('Fable') })],
  ]],
  ['a weekly_scoped without a model name', [
    ['no scope', limit('weekly_scoped')], ['no model', limit('weekly_scoped', { scope: { model: null, surface: null } })],
    ['no name', limit('weekly_scoped', { scope: { model: {}, surface: null } })], ['a surface alone', limit('weekly_scoped', { scope: { model: null, surface: 'web' } })],
  ]],
  ['a scope text or a kind that the tool gives a meaning of its own', [
    ['all-models', limit('weekly_scoped', { scope: modelScope('all-models') })], ['not stated', limit('weekly_scoped', { scope: modelScope('not stated') })],
    ['all-models in an unknown kind', limit('monthly_scoped', { scope: modelScope('all-models') })],
    ['spend', limit('spend')], ['5h', limit('5h')], ['7d', limit('7d')],
  ]],
  ['a limit that is not an object', [['null', null], ['text', mark], ['a list', [limit('session')]]]],
];

for (const [name, cases] of refusals) {
  test(`QF5: reportUnreadable, exit 9, and none of the good limits stored, for ${name}`, needsStandIn, async () => {
    await withFilledHome(async (home) => {
      for (const [label, value] of cases) {
        const good = [limit('weekly_all'), limit('weekly_scoped', { scope: modelScope('Fable') })];
        // JSON.stringify turns infinity into null, so that one is written as text.
        await home.standIn.plan({ stdout: marked(eventsWith([...good, value])).replace('"INFINITE"', '1e999'), stderr: mark });
        await assertFails(home, unreadable, label);
      }
    });
  });
}

test('QF5: storeUnavailable, exit 3, before Claude Code is started when a newer version made the store', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport });
    await home.open((store) => { store.database.run("UPDATE meta SET value = '8' WHERE key = 'schemaVersion'"); });
    await assertFails(home, { code: 'storeUnavailable', exit: 3, words: words['BX-01'], started: 0 }, 'a newer store');
  });
});

test('QF5: storeUnavailable, exit 3, when the store cannot take the readings once Claude Code has ended', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    const go = path.join(home.root, 'go');
    await home.standIn.plan({ stdout: wholeReport, waitForFile: go });
    const before = await home.tables();
    let release: (() => Promise<void>) | undefined;
    try {
      const result = await home.run(fetchJson, { onStart: async (child) => {
        const up = await until(async () => (await home.standIn.starts()).length > 0 || child.exitCode !== null, 10_000);
        if (!up || child.exitCode !== null) return;
        release = await acquireStoreLock(home.store);
        await writeFile(go, '');
      } });
      assert.equal(result.status, 3, `the exit code of storeUnavailable: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), { schema: 'aiplanaudit.quotaFetchError.v1', code: 'storeUnavailable', message: words['BX-01'] });
      assert.equal((await home.standIn.starts()).length, 1);
    } finally { await release?.(); }
    assert.deepEqual(await home.tables(), before);
  });
});

test('QF5: what the fetch refuses as a usage error exits 1 with its own words, and Claude Code is not started', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport });
    // A usage error comes before the working folder is judged.
    const working = path.join(await home.defaultFolder(), 'claude-usage');
    await mkdir(working, { recursive: true });
    await writeFile(path.join(working, 'in-the-way'), '');
    const second = path.join(home.root, 'second');
    await mkdir(second);
    const before = await home.tables();
    const cases: Array<[string[], WordId, Record<string, string>?, NodeJS.ProcessEnv?]> = [
      [['--fetch', '--vendor', 'codex'], 'BW-05.j'], [['--fetch', '--vendor', 'cursor'], 'BW-05.j'],
      [['--fetch'], 'BW-05.k', {}, { CLAUDE_CONFIG_DIR: [home.config, second].join(path.delimiter) }],
      [['--fetch'], 'BW-05.s', {}, { AIPLANAUDIT_CLAUDE: './claude' }], [['--fetch'], 'BW-05.s', {}, { AIPLANAUDIT_CLAUDE: 'claude' }],
      [['--timeout', '10'], 'BW-05.l'],
      ...['4', '301', '5.5', 'soon'].map((value): [string[], WordId, Record<string, string>] => [['--fetch', '--timeout', value], 'BW-05.m', { value }]),
    ];
    for (const [args, id, values, env] of cases) {
      for (const format of [[], ['--json']]) {
        const result = await home.run(['quota', ...args, ...format], { env: env ?? {} });
        const label = `${args.join(' ')} ${JSON.stringify(env ?? {})}`;
        assert.ok(result.stderr.includes(said(id, values)), `${label}: ${result.stderr}`);
        assert.deepEqual([result.status, result.stdout], [1, ''], label);
      }
    }
    assert.equal((await home.standIn.starts()).length, 0, 'Claude Code was started');
    assert.deepEqual(await home.tables(), before);
    await rm(path.join(working, 'in-the-way'));
    assert.equal((await fetched(home, { stdout: wholeReport }, [...fetchJson, '--timeout', '300'])).fetch?.readings, 2, 'the good form does not work either');
  });
});

const pidOf = (events: StandInEvent[], name: string): number => Number(events.find((event) => event.event === name)?.pid ?? 0);

test('QF6: at the time limit Claude Code and the child it started are ended, by force after 2 seconds more, and the error is claudeTimedOut', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    const before = await home.tables();
    await home.standIn.plan({ stdout: wholeReport, stderr: mark, wait: 'forever', ignoreSignals: true, child: { holdOutput: true, ignoreSignals: true } });
    const result = await home.run([...fetchJson, '--timeout', '5']);
    assert.equal(result.status, 5, `the exit code of claudeTimedOut: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { schema: 'aiplanaudit.quotaFetchError.v1', code: 'claudeTimedOut', message: said('BW-05.c', { seconds: 5 }) });
    const took = result.closedAt - result.startedAt;
    assert.ok(took >= 5_000 && took < 20_000, `the run took ${took} ms`);
    const events = await home.standIn.events();
    const polite = events.find((event) => event.event === 'signal');
    assert.ok(polite, 'Claude Code was not asked to end before it was made to');
    const forced = result.closedAt - Number(polite.at);
    assert.ok(forced >= 1_500, `the force came ${forced} ms after the polite signal`);
    for (const name of ['start', 'child']) {
      const pid = pidOf(events, name);
      assert.ok(pid > 1);
      assert.ok(await until(() => !alive(pid), 2_000), `${name} is still running`);
    }
    assert.equal(result.stderr.includes(mark), false);
    assert.deepEqual(await home.tables(), before);
  });
});

test('QF6: without --timeout a report that takes 7 seconds is read', needsStandIn, async () => {
  await withHome(async (home) => {
    assert.equal((await fetched(home, { stdout: wholeReport, wait: 7_000 })).fetch?.readings, 2);
  });
});

test('QF6: a child that holds the output open after Claude Code has exited is not waited for and is left alone', needsStandIn, async () => {
  await withHome(async (home) => {
    await home.standIn.plan({ stdout: wholeReport, child: { holdOutput: true } });
    const result = await home.run([...fetchJson, '--timeout', '25']);
    assert.equal(result.status, 0, `the fetch did not work: ${result.stderr}`);
    assert.equal((JSON.parse(result.stdout) as QuotaJson).fetch?.readings, 2);
    assert.ok(result.closedAt - result.startedAt < 15_000, 'the fetch waited for the child');
    const child = pidOf(await home.standIn.events(), 'child');
    assert.ok(child > 1 && alive(child), 'the child was ended');
  });
});

test('QF6: output over 8 MiB is reportUnreadable, at once and whatever the exit code, and 8 MiB is read', needsStandIn, async () => {
  await withFilledHome(async (home) => {
    // Never ends by itself: only a tool that stops at the size gives this answer before the time limit.
    await home.standIn.plan({ stdout: wholeReport, flood: 9 * mebibyte, wait: 'forever' });
    const [first] = await assertFails(home, unreadable, 'over 8 MiB and still running', {}, ['--timeout', '60']);
    assert.ok((first?.closedAt ?? 0) - (first?.startedAt ?? 0) < 30_000, 'the size did not end it');
    for (const started of await home.standIn.starts()) assert.ok(await until(() => !alive(started.pid), 2_000), 'Claude Code is still running');
    await home.standIn.plan({ stdout: wholeReport, flood: 9 * mebibyte, exitCode: 3 });
    await assertFails(home, unreadable, 'over 8 MiB and exit 3');
    const whole = await fetched(home, { stdout: wholeReport, flood: 8 * mebibyte - Buffer.byteLength(wholeReport) });
    assert.equal(whole.fetch?.readings, 2, '8 MiB exactly was refused');
    // What goes to standard error is thrown away and does not count.
    assert.equal((await fetched(home, { stdout: wholeReport, stderr: 'e'.repeat(9 * mebibyte) })).fetch?.readings, 2);
  });
});

test('QF6: Ctrl-C, a termination signal and a closed terminal end the whole group, store nothing and exit 128 plus the signal', needsStandIn, async () => {
  for (const [signal, exit] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    await withFilledHome(async (home) => {
      // Usage-sharing is on, so a daily send could follow.
      const env = { DO_NOT_TRACK: undefined };
      const before = await home.tables();
      const sent = await sinkRequests();
      await home.standIn.plan({ stdout: wholeReport, wait: 'forever', child: { holdOutput: true } });
      const result = await home.run(fetchPlain, { env, onStart: async (child) => {
        const printed = async (): Promise<boolean> => (await home.standIn.events()).some((event) => event.event === 'printed');
        await until(async () => await printed() || child.exitCode !== null, 10_000);
        if (child.exitCode === null) child.kill(signal);
      } });
      const events = await home.standIn.events();
      assert.ok(pidOf(events, 'child') > 1, `Claude Code was not started: ${result.stderr}`);
      assert.deepEqual([result.status, result.signal], [exit, null], signal);
      assert.equal(result.stdout, '');
      for (const name of ['start', 'child']) assert.ok(await until(() => !alive(pidOf(events, name)), 4_000), `${name} is still running after ${signal}`);
      assert.deepEqual(await home.tables(), before);
      assert.equal(await sinkRequests(), sent, `a daily send ran after ${signal}`);
      const next = await home.run(['quota', '--no-scan'], { env });
      assert.equal(next.status, 0, next.stderr);
      assert.ok(await sinkRequests() > sent, 'no send was due, so this test did not cover it');
    });
  }
});

test('QF8: nothing but the readings of a report is kept or printed: not the login lapse time, the session block, money, ids, paths or text', needsStandIn, async () => {
  const lapse = '2091-03-04T05:06:07.000Z';
  const numbers = { cost: 918_273_641, api: 918_273_642, duration: 918_273_643, added: 918_273_644, removed: 918_273_645, limit: 918_273_646, used: 918_273_647, share: 918_273_648 };
  const markers = ['2091-03-04', String(Date.parse(lapse)), String(Date.parse(lapse) / 1000), '91827364', 'NEVER-KEPT'];
  await withHome(async (home) => {
    const env = { DO_NOT_TRACK: undefined };
    await home.json(['scan', '--json'], { env });
    const records = await home.open((store) => store.records().length);
    assert.equal(records, 4);
    const events = sampleEvents();
    const report = reportOf(events);
    report.session = { total_cost_usd: numbers.cost, total_api_duration_ms: numbers.api, total_duration_ms: numbers.duration, total_lines_added: numbers.added,
      total_lines_removed: numbers.removed, model_usage: { 'NEVER-KEPT-model': { inputTokens: numbers.cost } } };
    report.rate_limits.extra_usage = { is_enabled: 'NEVER-KEPT-enabled', monthly_limit: numbers.limit, used_credits: numbers.used, utilization: numbers.share, currency: 'NEVER-KEPT-currency' };
    for (const item of report.rate_limits.limits as Json[]) Object.assign(item, { group: 'NEVER-KEPT-group', is_active: 'NEVER-KEPT-active', id: 'NEVER-KEPT-limit-id' });
    Object.assign(events[0] ?? {}, { session_id: 'NEVER-KEPT-session', uuid: 'NEVER-KEPT-uuid', cwd: '/NEVER-KEPT/cwd', memory_paths: ['/NEVER-KEPT/memory'] });
    Object.assign(events[1] ?? {}, { uuid: 'NEVER-KEPT-uuid', message: { id: 'NEVER-KEPT-message', content: [{ type: 'text', text: 'NEVER-KEPT text of the assistant' }] } });
    Object.assign(events[2] ?? {}, { credential_expires_at: lapse, result: 'NEVER-KEPT text of the result', session_id: 'NEVER-KEPT-session', total_cost_usd: numbers.cost });
    const plan: Plan = { stdout: lines(events), stderr: 'NEVER-KEPT on standard error\n' };
    const document = await fetched(home, plan, fetchJson, env);
    assert.equal(document.fetch?.readings, 2);
    assert.ok((await home.standIn.starts())[0]?.args.includes('--no-session-persistence'), 'Claude Code was not told to leave no transcript');
    const places: Array<[string, string]> = [['quota --fetch --json', JSON.stringify(document)]];
    for (const format of [[], ['--csv'], ['--ndjson']]) {
      const printed = await home.run([...fetchPlain, ...format], { env });
      assert.equal(printed.status, 0, printed.stderr);
      places.push([`quota --fetch ${format.join('')}`, printed.stdout + printed.stderr]);
    }
    assert.equal(await home.open((store) => store.records().length), records, 'the fetch added a usage record');
    assert.equal(await home.open((store) => store.quotaObservations().length), 8);
    for (const args of [['report', '--json'], ['rate', '--json'], ['drift', '--json'], ['quota', '--json'], ['doctor', '--json'], ['telemetry', 'show', '--json'],
      ...['json', 'csv', 'ndjson', 'html'].map((format) => ['export', '--format', format, '--all']), ['export', '--format', 'html']]) {
      const printed = await home.run(args, { env });
      assert.equal(printed.status, 0, `${args.join(' ')}: ${printed.stderr}`);
      places.push([args.join(' '), printed.stdout + printed.stderr]);
    }
    const tables = await home.tables();
    assert.ok((tables.receipts?.length ?? 0) > 3, 'no receipt was stored, so none was searched');
    for (const [name, rows] of Object.entries(tables)) places.push([`table ${name}`, rows.join('\n')]);
    for (const folder of [home.store, await home.defaultFolder()]) {
      for (const entry of await readdir(folder, { recursive: true })) {
        const file = path.join(folder, entry);
        if ((await stat(file)).isFile()) places.push([file, (await readFile(file)).toString('latin1')]);
      }
    }
    const found = places.flatMap(([name, text]) => markers.filter((marker) => text.includes(marker)).map((marker) => `${name}: ${marker}`));
    assert.deepEqual(found, []);
  }, { transcripts: true });
});

// The Wednesday noon, in UTC, of the week this many weeks before now: one day and one ISO week in every zone CI uses.
const wednesday = (weeksBefore: number): number => {
  const now = new Date();
  const monday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (now.getUTCDay() || 7) + 1);
  return monday + (2 * 24 + 12 - weeksBefore * 7 * 24) * 3_600_000;
};
const iso = (time: number): string => new Date(time).toISOString();

function seedRecord(store: Store, id: string, at: number, inputTokens: number): void {
  const record: StoreRecord = { id: `claude:${id}`, vendor: 'claude', machineId: store.machineId, accountId: null, sessionId: `session-${id}`, parentSessionId: null,
    projectKey: null, model: 'claude-sonnet-4-5', tier: 'standard', inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
    reasoningTokens: 0, at: iso(at), localDay: iso(at).slice(0, 10), readerVersion: 'claude-2', sourceFile: 'made-up', sourceOffset: at / 1000 };
  assert.equal(store.insertRecord(record), true);
}

test('QF9: the daily snapshot is the same, byte for byte, with fetched readings that rate uses and that would move it', async () => {
  await withHome(async (home) => {
    const env = { DO_NOT_TRACK: undefined };
    const hour = 3_600_000;
    await home.open((store) => {
      for (const week of [1, 2, 3]) {
        const noon = wednesday(week);
        // 100,000 tokens for 5 percent: 20,000 a percent, the range from 10k to 100k.
        for (const [offset, usedPercent] of [[0, 10], [2, 15]] as const) seedReading(store, makeQuotaObservation, { usedPercent, observedAt: iso(noon + offset * hour), resetsAt: iso(noon + 48 * hour) });
        seedRecord(store, `week-${week}`, noon + hour, 100_000);
      }
    });
    // Both snapshots name the UTC day.
    const left = 86_400_000 - Date.now() % 86_400_000;
    if (left < 60_000) await pause(left + 1_000);
    const show = async (): Promise<string> => {
      const result = await home.run(['telemetry', 'show', '--json'], { env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const without = await show();
    assert.match(without, /"windowLabel":"7d","model":null,"tokensPerPercentBucket":"10k-100k"/);
    await home.open((store) => {
      for (const week of [1, 2, 3]) {
        const noon = wednesday(week);
        // The same tokens for 50 percent: 2,000 a percent, under 10k.
        for (const [offset, usedPercent] of [[0, 10], [2, 60]] as const) seedReading(store, makeQuotaObservation, { usedPercent, source: 'claudeUsage', severity: 'normal',
          observedAt: iso(noon + offset * hour), resetsAt: iso(noon + 48 * hour) });
      }
    });
    const rate = await home.json<{ summaries: Array<{ model: string | null; median: { tokensPerPercent: { total: number } } | null }> }>(['rate', '--no-scan', '--json'], { env });
    assert.equal(rate.summaries.find((summary) => summary.model === null)?.median?.tokensPerPercent.total, 2_000, 'rate does not use the fetched readings, so the snapshot could not differ');
    assert.equal(await show(), without);
  });
});

test('QF10: one week read by both sources is one row in quota, the newest reading, with the source it came from', needsStandIn, async () => {
  await withHome(async (home) => {
    await home.open((store) => { seedReading(store, makeQuotaObservation, { usedPercent: 5, observedAt: iso(Date.now() - 60_000), resetsAt: iso(Date.now() + 86_400_000) }); });
    const document = await fetched(home, { stdout: lines(eventsWith([limit('weekly_all', { percent: 6 })])) });
    assert.deepEqual(observed(document).map(brief), [['7d', 10_080, 'all-models', 6, 'normal', 'claudeUsage']]);
    await home.open((store) => { seedReading(store, makeQuotaObservation, { usedPercent: 7, observedAt: iso(Date.now()) }); });
    const later = await home.json<QuotaJson>(['quota', '--no-scan', '--vendor', 'claude', '--json']);
    assert.deepEqual(observed(later).map(brief), [['7d', 10_080, 'all-models', 7, null, 'statusline']]);
  });
});

const quotaSection = (html: string): string => /<section id="quota"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

test('QF10: the HTML report shows the scope of a fetched limit and any severity but normal', needsStandIn, async () => {
  await withHome(async (home) => {
    await fetched(home, { stdout: lines(eventsWith([limit('weekly_all'), limit('weekly_scoped', { scope: modelScope('Fable'), severity: 'warning', percent: 81 })])) });
    const both = await home.run(['export', '--format', 'html']);
    assert.equal(both.status, 0, both.stderr);
    const rows = quotaSection(both.stdout).split('<article ').slice(1).filter((row) => row.includes('7d window'));
    assert.equal(rows.length, 2);
    const scoped = rows.find((row) => row.includes('81%')) ?? '';
    const plain = rows.find((row) => row.includes('12%')) ?? '';
    assert.ok(scoped.includes('Fable') && scoped.includes('warning'), scoped);
    assert.ok(plain.includes('all-models'), 'two rows of one window do not say which is which');
    assert.doesNotMatch(plain, /normal/);
  });
  // One fetched limit alone, of one model.
  await withHome(async (home) => {
    await fetched(home, { stdout: lines(eventsWith([limit('weekly_scoped', { scope: modelScope('Fable') })])) });
    assert.match(quotaSection((await home.run(['export', '--format', 'html'])).stdout), /Fable/);
  });
});

test('QF10: the HTML report over status line readings alone names no scope and no severity', async () => {
  await withHome(async (home) => {
    await home.open((store) => {
      seedReading(store, makeQuotaObservation, { usedPercent: 7, observedAt: iso(Date.now() - 60_000) });
      seedReading(store, makeQuotaObservation, { usedPercent: 8, observedAt: iso(Date.now() - 60_000), windowLabel: '5h', windowMinutes: 300 });
    });
    const section = quotaSection((await home.run(['export', '--format', 'html'])).stdout);
    assert.match(section, /7d window[\s\S]*7%|7%[\s\S]*7d window/);
    assert.doesNotMatch(section, /all-models|scope|severity|normal/i);
  });
});

test('QF13: quota --help lists --fetch and each new option with its words, the exit codes 4 to 9 and the notes', async () => {
  await withHome(async (home) => {
    const flat = (text: string): string => text.replace(/\s+/g, ' ');
    const help = await home.run(['quota', '--help']);
    assert.equal(help.status, 0);
    const listed = flat(help.stdout);
    for (const [flag, id] of [['--fetch', 'BW-04.a'], ['--timeout <seconds>', 'BW-04.b'], ['--max-age <age>', 'BW-04.c'], ['--fail-over <percent>', 'BW-04.d'],
      ['--fail-on <severity>', 'BW-04.e'], ['--no-receipt', 'BW-04.f']] as const) {
      assert.ok(listed.includes(`${flag} ${words[id]}`), `${flag}: ${help.stdout}`);
    }
    assert.ok(help.stdout.includes(`  ${words['BW-23.c']}\n`), help.stdout);
    const manual = (await home.run(['help', 'quota'])).stdout.split('\n').map((line) => line.trim());
    for (const id of ['BW-04.i', 'BW-04.j'] as const) assert.ok(manual.includes(words[id]), id);
    for (const verb of ['report', 'rate', 'drift']) {
      assert.ok(flat((await home.run([verb, '--help'])).stdout).includes(`--no-receipt ${words['BW-04.f']}`), `${verb} --no-receipt`);
    }
    const root = flat((await home.run(['--help'])).stdout);
    assert.ok(root.includes(`AIPLANAUDIT_CLAUDE ${words['BW-04.g']}`), 'AIPLANAUDIT_CLAUDE');
  });
});

test('QF13: sources names quota --fetch, what it keeps and which stores are upgraded', async () => {
  await withHome(async (home) => {
    const text = (await home.run(['sources'])).stdout;
    const document = await home.json<{ networkSummary: string; store: { access: string } }>(['sources', '--json']);
    assert.ok(text.includes(`Network endpoints: ${words['BW-07.e']}\n`), text);
    assert.equal(document.networkSummary, words['BW-07.e']);
    assert.ok(text.split('\n').includes(words['BW-07.g']), text);
    assert.equal(document.store.access, words['BW-23.a']);
    assert.ok(text.includes(`Store (${words['BW-23.a']}): `), text);
  });
});

test('QF13: the first-run notice does not say that the status line is the only way to Claude quota', async () => {
  await withHome(async (home) => {
    const notice = (await home.run(['scan'])).stderr;
    assert.match(notice, /adds Claude quota history/);
    assert.doesNotMatch(notice, /\bonly (?:from|through|by|with|way)\b[^.]*(?:status ?line|Claude quota)/i);
  });
});

test('QF13: the README and the documents carry the words on quota --fetch', async () => {
  const documents: Array<[string, WordId[]]> = [
    ['README.md', ['BW-07.d']],
    [path.join('docs', 'privacy.md'), ['BW-07.a']],
    [path.join('docs', 'data-sources.md'), ['BW-07.c']],
    [path.join('docs', 'reference.md'), ['BW-01.a', 'BW-01.b', 'BW-01.c', 'BW-01.d', 'BW-01.e', 'BW-01.f', 'BW-02.a', 'BW-02.b', 'BW-02.c', 'BW-02.d', 'BW-02.e', 'BW-02.f',
      'BW-02.g', 'BW-02.h', 'BW-02.i', 'BW-03.a', 'BW-03.b', 'BW-03.c', 'BW-04.h', 'BW-40', 'BW-41', 'BW-43']],
  ];
  const missing: string[] = [];
  for (const [file, ids] of documents) {
    const text = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
    for (const id of ids) if (!text.includes(words[id])) missing.push(`${id} ${file}: ${words[id].slice(0, 60)}`);
  }
  assert.deepEqual(missing, []);
});

test('IS61: the privacy page no longer says that the fetch prints when the login expires', async () => {
  const text = await readFile(path.join('docs', 'privacy.md'), 'utf8');
  assert.doesNotMatch(text, /login expires/i, 'docs/privacy.md still says that the time a login expires is printed');
});
