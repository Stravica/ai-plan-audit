// The numbered issues about commands and what they print: options that do something or are refused, options on either side
// of the verb, help, doctor, receipts with figures, and the notices. Each run has a scratch home of its own.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { buildDrift } from '../../engine/src/drift/index.js';
import { atMinute, MADE_UP_MODEL, usageRow } from '../../engine/src/issue-fixtures.js';
import { priceSnapshot } from '../../engine/src/prices/index.js';
import { makeQuotaObservation } from '../../engine/src/quota/index.js';
import { buildRate } from '../../engine/src/rate/index.js';
import type { Store } from '../../engine/src/store/index.js';
import { updateCheckStatePath, type FeedCheckResult } from '../../engine/src/update/index.js';
import { verbRegistry, type VerbDefinition } from '../src/registry.js';
import { doctorResult } from '../src/verbs/doctor.js';
import { formatNewerVersionNotice } from '../src/verbs/update.js';
import { MACHINE, withHome, withoutNative, type Home, type Ran } from './issues-home.js';
import { fill, words } from './issue-words.js';

const ccusage = path.resolve('packages', 'engine', 'src', 'reconcile', 'fixtures', 'ccusage-20.0.50', 'unknown-claude.json');
const cursorCsv = path.resolve('packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', 'usage', 'usage.csv');
const UNTIL = '2026-10-30';

// Two weeks before the one of UNTIL and that week, one Codex limit that rises in each, a rise late on a Sunday that is a
// Monday further east, a model without a price, and two Claude records and a reading.
function plantUsage(store: Store): void {
  const reading = (at: string, usedPercent: number, vendor: 'claude' | 'codex' = 'codex'): void => {
    store.insertQuotaObservation(makeQuotaObservation({ vendor, machineId: MACHINE, accountId: vendor === 'codex' ? 'account-one' : null, windowLabel: '5h', windowMinutes: 300,
      usedPercent, resetsAt: `${at.slice(0, 10)}T20:00:00.000Z`, observedAt: at, scope: 'all-models', source: vendor === 'codex' ? 'rollout' : 'statusline' }));
  };
  for (const [index, day] of ['2026-10-12', '2026-10-19', '2026-10-25', '2026-10-26'].entries()) {
    reading(atMinute(day, 0), 10);
    store.upsertRecord(usageRow({ id: `codex:response:${day}`, vendor: 'codex', at: atMinute(day, 5), machineId: MACHINE, accountId: 'account-one', model: 'gpt-6-sol', inputTokens: 1000 * (index + 1) }));
    reading(atMinute(day, 9), 20);
  }
  store.upsertRecord(usageRow({ id: 'codex:response:made-up', vendor: 'codex', at: atMinute('2026-10-26', 30), machineId: MACHINE, accountId: 'account-one', model: MADE_UP_MODEL, inputTokens: 500 }));
  store.upsertRecord(usageRow({ id: 'claude:message-one:request-one:0', vendor: 'claude', at: atMinute('2026-10-26', 31), machineId: MACHINE, model: 'claude-opus-5-5', inputTokens: 400, outputTokens: 40 }));
  reading(atMinute('2026-10-26', 32), 7, 'claude');
  // The day and model of the ccusage file.
  store.upsertRecord(usageRow({ id: 'claude:message-two:request-two:0', vendor: 'claude', at: atMinute('2026-01-15', 5), machineId: MACHINE, model: 'claude-sonnet-4-5', inputTokens: 50, outputTokens: 7 }));
  store.insertRawEvent({ vendor: 'codex', sourceFile: 'made-up', sourceOffset: 1, sniffedVersion: '0.166.0', readerVersion: 'codex-2', eventKind: 'made_up_line', becameRecord: false, envelope: '{}' });
}

// What a run says, without the time it was made and the id of its receipt.
const said = (result: Ran): string => [result.status, result.stdout, result.stderr].join('\n')
  .replace(/"generatedAt":"[^"]+"/g, '"generatedAt":"-"').replace(/r-[0-9a-f]{24}/g, 'r-').replace(/"sizeBytes":\d+/g, '"sizeBytes":0');
const longName = (flag: { name: string }): string => flag.name.split(',').at(-1)!.trim();

// --------------------------------------------------------------------------------------------------------- IS9 and IS18

const positionals: Record<string, string[]> = { receipt: ['--for'], reconcile: ['--ccusage', ccusage], rate: ['--until', UNTIL], drift: ['--until', UNTIL], 'cursor import': [cursorCsv] };
const scans = new Set(['report', 'quota', 'rate', 'drift', 'prices', 'reconcile']);

async function plantAll(home: Home): Promise<Record<string, string[]>> {
  await mkdir(home.claude, { recursive: true });
  await home.withStore(plantUsage);
  const file = path.join(home.root, 'import.json');
  await writeFile(file, home.run(['export', '--all', '--format', 'json']).stdout);
  home.run(['scan']);
  return { ...positionals, import: [file] };
}

test('IS9 and IS18: every verb takes --quiet, and every verb but scan takes --no-scan', async () => {
  await withHome(async (home) => {
    const extra = await plantAll(home);
    const refused: string[] = [];
    for (const verb of verbRegistry) for (const flag of ['--quiet', '--no-scan']) {
      if (verb.name === 'scan' && flag === '--no-scan') continue;
      const base = [...verb.command, ...(extra[verb.name] ?? [])];
      const [without, withFlag] = [home.run(base), home.run([...base, flag])];
      if (withFlag.status !== without.status || /unknown flag|unexpected argument/.test(withFlag.stderr)) refused.push(`${verb.name} ${flag}: exit ${withFlag.status} ${withFlag.stderr.trim()}`);
    }
    assert.deepEqual(refused, []);
  });
});

test('IS9 and IS18: every option in the registry changes what its verb does, or is refused', async () => {
  const values: Record<string, string> = { '--since': '2099-01-01', '--until': '2000-01-01', '--vendor': 'claude', '--account': 'nobody', '--machine': 'nobody', '--model': 'nobody', '--tz': 'Pacific/Kiritimati',
    '--by': 'model', '--format': 'csv', '--fail-on': 'info', '--timeout': '60', '--max-age': '1m', '--fail-over': '1', '--correct-day': '2026-10-26', '--correct-model': 'gpt-6-sol',
    '--correct-category': 'unknown', '--correct-tokens': '5', '--correct-cost-micro-usd': '5', '--reason': 'made-up' };
  // Left out: help, the version, the store, what the test above covers, the two that reach outside this machine, what a
  // base run holds already, and statusline install --yes, which needs the command on the program path (cli.test.ts).
  const leftOut = new Set(['--help', '--version', '--store', '--quiet', '--ccusage', '--for', 'quota --fetch', 'prices --check', 'export --json', 'statusline install --yes']);
  const formats = new Set(['--json', '--csv', '--ndjson', '--format']);
  await withHome(async (home) => {
    const extra = await plantAll(home);
    const without = new Map<string, string>();
    const idle: string[] = [];
    for (const verb of verbRegistry) for (const flag of verb.flags) {
      const name = longName(flag);
      if (leftOut.has(name) || leftOut.has(`${verb.name} ${name}`) || (name === '--no-scan' && !scans.has(verb.name))) continue;
      const asJson = !formats.has(name) && verb.name !== 'export' && verb.flags.some((item) => item.name === '--json');
      const base = [...verb.command, ...(extra[verb.name] ?? []), ...(asJson ? ['--json'] : []), ...(scans.has(verb.name) && name !== '--no-scan' ? ['--no-scan'] : [])];
      const key = base.join(' ');
      if (!without.has(key)) without.set(key, said(home.run(base)));
      // The ccusage file is one of Claude, so there the other vendor is the one that changes the comparison.
      const own = ({ 'quota --fail-on': 'warning', 'reconcile --vendor': 'codex' } as Record<string, string>)[`${verb.name} ${name}`];
      const value = flag.value ? [own ?? values[name] ?? 'made-up'] : [];
      const withFlag = home.run([...base, name, ...value]);
      if (withFlag.status !== 1 && said(withFlag) === without.get(key)) idle.push(`${verb.name} ${name}`);
    }
    assert.deepEqual(idle, []);
  });
});

const refusal = (result: Ran): unknown => [result.status, result.stdout, result.stderr.trim()];
const usageError = (text: string): unknown => [1, '', `aiplanaudit: ${text}`];

test('IS9 and IS18: an option that cannot do anything where it stands is a usage error that says what to do', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const { receiptId } = home.json<{ receiptId: string }>(['report', '--json', '--no-scan']);
    const filters = [['--vendor', 'codex'], ['--since', '4w'], ['--until', UNTIL], ['--account', 'a'], ['--machine', 'm'], ['--model', 'm'], ['--tz', 'UTC'], ['--by', 'model']];
    const cases: Array<[string[], string]> = [
      [['scan', '--no-scan'], words.scanNoScan], [['quota', '--tz', 'UTC', '--no-scan'], 'unknown flag: --tz'],
      ...filters.map((filter): [string[], string] => [['receipt', receiptId, ...filter], words.receiptFilter]),
      [['export', '--format', 'json', '--csv'], words.exportFormats], [['export', '--csv', '--ndjson'], words.exportFormats], [['export', '--format', 'html', '--csv'], words.exportFormats],
      [['export', '--format', 'html', '--ndjson'], words.exportFormats], [['export', '--full-session-ids'], words.exportSessionIds], [['export', '--format', 'csv', '--full-session-ids'], words.exportSessionIds],
      ...['json', 'csv', 'ndjson'].map((format): [string[], string] => [['export', '--format', format, '--tz', 'UTC'], words.exportZone]),
    ];
    const got = cases.map(([args]) => [args.slice(0, 1).concat(args.slice(receiptId === args[1] ? 2 : 1)).join(' '), refusal(home.run(args))]);
    assert.deepEqual(got, cases.map(([args, text]) => [args.slice(0, 1).concat(args.slice(receiptId === args[1] ? 2 : 1)).join(' '), usageError(text)]));
  });
});

test('IS9 and IS18: prices takes no --tz, and receipt no --csv or --ndjson, since they change nothing there', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const got = [['prices', '--no-scan', '--tz', 'UTC'], ['receipt', '--for', '--csv'], ['receipt', '--for', '--ndjson']].map((args) => {
      const result = home.run(args);
      return [args.join(' '), result.status, result.stdout, args.some((arg) => arg.startsWith('--') && result.stderr.includes(arg))];
    });
    assert.deepEqual(got, got.map(([name]) => [name, 1, '', true]));
  });
});

test('IS9 and IS18: export --csv and --ndjson choose the format, and the same format named twice is no error', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const output = (...args: string[]): unknown => { const result = home.run(['export', ...args]); return [result.status, result.stdout]; };
    const [json, csv, ndjson] = ['json', 'csv', 'ndjson'].map((format) => output('--format', format));
    assert.equal(new Set([json, csv, ndjson].map(String)).size, 3);
    assert.deepEqual({ csv: output('--csv'), twice: output('--format', 'csv', '--csv'), ndjson: output('--ndjson'), json: output('--json') }, { csv, twice: csv, ndjson, json });
  });
});

test('IS9 and IS18: the documented receipt --for --by day --no-scan and export --format html --tz still work', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const receipt = home.run(['receipt', '--for', '--by', 'day', '--no-scan']); const html = home.run(['export', '--format', 'html', '--tz', 'UTC', '--all']);
    assert.deepEqual([receipt.status, receipt.stdout.startsWith('# Receipt r-'), html.status, html.stdout.startsWith('<!')], [0, true, 0, true]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS10

test('IS10: every option of a verb stands in one of its forms, or in the group that a form names', () => {
  // -h, --help and --version stand in no form, for no verb.
  const group = new Set(['--json', '--csv', '--ndjson', '--quiet', '--no-scan', '--since', '--until', '--vendor', '--account', '--machine', '--model', '--tz', '--store']);
  const missing = (verb: VerbDefinition): string[] => verb.flags.map(longName).filter((name) => !['--help', '--version'].includes(name)
    && !verb.forms.some((form) => new RegExp(`${name}(?![\\w-])`).test(form) || (form.includes('[reporting flags]') && group.has(name))));
  assert.deepEqual(Object.fromEntries(verbRegistry.map((verb) => [verb.name, missing(verb)] as const).filter(([, names]) => names.length > 0)), {});
});

// ------------------------------------------------------------------------------------------------- IS14, IS15 and IS16

interface DoctorJson { productVersion?: string; store: { driver: string; driverReason: string; exists: boolean }; findings: Array<{ kind: string; severity: string; detail: string }> }

test('IS14: with no store yet, doctor names the driver it could load and why, not the one it wished for', async () => {
  await withHome(async (home) => {
    const environment = await withoutNative(home);
    const { store } = home.json<DoctorJson>(['doctor', '--json'], environment);
    const whole = home.json<DoctorJson>(['doctor', '--json']).store;
    assert.deepEqual([store.exists, store.driver, store.driverReason.includes('made-up: no native file loads here'), whole.driver], [false, 'sql.js', true, 'better-sqlite3']);
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS17

test('IS17: the options that every verb takes work before the verb as they do after it', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    home.run(['scan']);
    const empty = path.join(home.root, 'empty-store');
    const pairs: Array<[string[], string[]]> = [
      [['--quiet', 'report'], ['report', '--quiet']], [['--no-scan', 'report'], ['report', '--no-scan']], [['--json', 'report', '--no-scan'], ['report', '--no-scan', '--json']],
      [['--store', home.store, 'report', '--no-scan'], ['report', '--no-scan', '--store', home.store]], [['--store', home.store, '--quiet', '--no-scan', 'quota'], ['quota', '--store', home.store, '--quiet', '--no-scan']],
      [['--json', 'doctor'], ['doctor', '--json']], [['--quiet', 'statusline', 'remove'], ['statusline', 'remove', '--quiet']],
      // The one after the verb holds.
      [['--store', empty, 'report', '--no-scan', '--store', home.store], ['report', '--no-scan', '--store', home.store]],
      [['--store', home.store], []], [['--store', home.store, '--help'], ['--help']],
    ];
    const got = pairs.map(([before]) => said(home.run(before))); const wanted = pairs.map(([, after]) => said(home.run(after)));
    assert.deepEqual(pairs.filter((_, index) => got[index] !== wanted[index]).map(([before]) => before.join(' ').replaceAll(home.root, '')), []);
  });
});

test('IS17: an option of one verb, or one the verb does not take, is still refused before the verb', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const got = [['--by', 'model', 'report'], ['--vendor', 'codex', 'report'], ['--fetch', 'quota'], ['--json', 'help']].map((args) => { const result = home.run(args); return [args.join(' '), result.status, result.stdout]; });
    assert.deepEqual(got, got.map(([name]) => [name, 1, '']));
  });
});

// ------------------------------------------------------------------------------------------------------- IS20 and IS22

test('IS20: doctor --json gives the version of the product, the one that version --json gives', async () => {
  await withHome(async (home) => {
    const { version } = home.json<{ version: string }>(['version', '--json']);
    assert.match(version, /^\d+\.\d+\.\d+/);
    assert.equal(home.json<DoctorJson>(['doctor', '--json']).productVersion, version);
  });
});

test('IS22: old prices are a warning only when a newer version is known, from this run or a stored check', async () => {
  const days = 45;
  const now = new Date(Date.parse(`${priceSnapshot.retrievedAt}T12:00:00.000Z`) + days * 86_400_000);
  const newer = { status: 'newer', feed: { version: '99.0.0' }, detail: 'made up', exitCode: 0 } as unknown as FeedCheckResult;
  const current = { status: 'current', feed: { version: '0.0.1' }, detail: 'made up', exitCode: 0 } as unknown as FeedCheckResult;
  const off = { status: 'disabled', feed: null, detail: 'made up', exitCode: 0 } as FeedCheckResult;
  const found = async (answer: FeedCheckResult, stored?: string | null): Promise<unknown> => {
    let finding: unknown;
    await withHome(async (home) => {
      if (stored !== undefined) {
        const state = updateCheckStatePath(home.store);
        await mkdir(path.dirname(state), { recursive: true });
        await writeFile(state, JSON.stringify({ schema: 'aiplanaudit.update-check-state.v1', checkedAt: new Date(now.getTime() - 3_600_000).toISOString(), version: stored }));
      }
      const held = (await doctorResult(home.store, now, async () => answer, async () => '0.1.0')).findings.filter((item) => item.kind === 'stalePriceSnapshot');
      finding = held.map((item) => [item.severity, item.detail]);
    });
    return finding;
  };
  const warn = [['warn', fill(words.staleNewer, { days, version: '99.0.0' })]]; const info = [['info', fill(words.staleNoNewer, { days })]];
  assert.deepEqual({ newer: await found(newer), current: await found(current), off: await found(off), storedNewer: await found(off, '99.0.0'), storedOlder: await found(off, '0.0.9'), storedNone: await found(off, null) },
    { newer: warn, current: info, off: info, storedNewer: warn, storedOlder: info, storedNone: info });
});

// ---------------------------------------------------------------------------------------------------------------- IS23

test('IS23: the HTML report has no Reconcile section, link or sentence', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const result = home.run(['export', '--format', 'html']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([...result.stdout.matchAll(/.{0,30}reconcil.{0,30}/gi)].map(([text]) => text), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS24

const rowsKept: Record<string, 'rows' | 'summaries'> = { quota: 'rows', drift: 'rows', rate: 'summaries' };
for (const [verb, field] of Object.entries(rowsKept)) {
  test(`IS24: a ${verb} receipt keeps the ${field} that were printed, and receipt <id> prints the table of the command again`, async () => {
    await withHome(async (home) => {
      await home.withStore(plantUsage);
      const until = verb === 'quota' ? [] : ['--until', UNTIL];
      const printed = home.json<{ receiptId: string } & Record<string, unknown>>([verb, '--json', '--no-scan', ...until]);
      const table = home.run([verb, '--no-scan', ...until]).stdout.split('\n');
      assert.ok(Array.isArray(printed[field]) && printed[field].length > 0);
      const kept = home.json<Record<string, unknown>>(['receipt', printed.receiptId, '--json']);
      const text = home.run(['receipt', printed.receiptId]).stdout.split('\n');
      // Of rate, the summaries are kept: the lines of single weeks are not.
      const figures = table.filter((line) => verb === 'rate' ? /: median /.test(line) : /^(ALERT )?(codex|claude|cursor) /.test(line));
      assert.ok(figures.length > 0, table.join('\n'));
      assert.deepEqual({ kept: kept[field], missing: figures.filter((line) => !text.includes(line)) }, { kept: printed[field], missing: [] });
    });
  });
}

test('IS24: the figures are part of a receipt\'s id, so the same readings a week later have another one', async () => {
  await withHome((home) => home.withStore((store) => {
    plantUsage(store);
    const [one, two] = [new Date('2026-10-30T12:00:00.000Z'), new Date('2026-11-06T12:00:00.000Z')];
    const rates = [one, two].map((now) => buildRate(store, {}, now)); const drifts = [one, two].map((now) => buildDrift(store, {}, now));
    assert.notDeepEqual(rates[0]?.summaries, rates[1]?.summaries);
    assert.deepEqual([rates, drifts].map((pair) => pair[0]?.receiptId === pair[1]?.receiptId), [false, false]);
    assert.equal(buildRate(store, {}, one).receiptId, rates[0]?.receiptId);
  }));
});

test('IS24: a receipt that 0.1.0 stored without figures prints as it did', async () => {
  await withHome(async (home) => {
    const kinds = ['quota', 'rate', 'drift'];
    const id = (index: number): string => `r-${String(index + 1).padStart(24, '0')}`;
    const body = (kind: string, index: number): object => ({ schema: 'aiplanaudit.receipt.v1', kind, id: id(index), options: { vendor: 'codex' } });
    await home.withStore((store) => {
      for (const [index, kind] of kinds.entries()) store.putReceipt({ id: id(index), inputsHash: id(index).slice(2), body: JSON.stringify(body(kind, index)), createdAt: atMinute('2026-10-26', index) });
    });
    assert.deepEqual(kinds.map((_, index) => [home.run(['receipt', id(index)]).stdout, home.json(['receipt', id(index), '--json'])]),
      kinds.map((kind, index) => [`# Receipt ${id(index)}\n\nKind: ${kind}\nOptions: {"vendor":"codex"}\n`, body(kind, index)]));
  });
});

// ------------------------------------------------------------------------------------------------------- IS26 and IS28

test('IS26: the line about a newer version says how to update', () => {
  assert.equal(formatNewerVersionNotice('99.0.0'), fill(words.newerVersion, { version: '99.0.0' }));
});

test('IS28: the root help names no switch made for tests, and in each block the descriptions start in one column', async () => {
  await withHome(async (home) => {
    const lines = home.run(['--help']).stdout.split('\n');
    const columns: Record<string, number[]> = {};
    let block = '';
    for (const line of lines) {
      if (/^\S.*:$/.test(line)) block = line;
      const row = /^ {2}(\S.*?)(?: {2,}| (?=[a-z]))(?=\S)/.exec(line);
      if (block === 'Environment:' && row) (columns[block] ??= []).push(/^ {2}\S+ */.exec(line)![0].length);
      const spaced = /^ {2}\S.*? {2,}(?=\S)/.exec(line);
      if (['Verbs:', 'Global flags:'].includes(block) && spaced) (columns[block] ??= []).push(spaced[0].length);
    }
    assert.ok(Object.values(columns).every((starts) => starts.length > 1) && Object.keys(columns).length === 3, JSON.stringify(columns));
    assert.deepEqual({ uneven: Object.keys(columns).filter((name) => new Set(columns[name]).size > 1), named: lines.filter((line) => /AIPLANAUDIT_TEST/.test(line)) }, { uneven: [], named: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS55

test('IS55: import, cursor import and receipt take their options before or after the file or the id', async () => {
  await withHome(async (home) => {
    await home.withStore(plantUsage);
    const file = path.join(home.root, 'export.json');
    await writeFile(file, home.run(['export', '--all', '--format', 'json']).stdout);
    const { receiptId } = home.json<{ receiptId: string }>(['report', '--json', '--no-scan']);
    const stores = (name: string): string => path.join(home.root, name);
    const pairs: Array<[string, string[], string[]]> = [
      ['import', ['import', '--store', stores('a'), '--json', file], ['import', file, '--store', stores('b'), '--json']],
      ['import, on both sides', ['import', '--json', file, '--store', stores('c')], ['import', file, '--store', stores('d'), '--json']],
      ['cursor import', ['cursor', 'import', '--store', stores('e'), '--json', cursorCsv], ['cursor', 'import', cursorCsv, '--store', stores('f'), '--json']],
      ['receipt', ['receipt', '--json', receiptId], ['receipt', receiptId, '--json']],
      ['receipt, with a store', ['receipt', '--store', home.store, receiptId], ['receipt', receiptId, '--store', home.store]],
    ];
    const plain = (result: Ran): string => said(result).replaceAll(home.root, '').replace(/\/[a-f]\b/g, '/store');
    assert.deepEqual(pairs.map(([name, before]) => [name, plain(home.run(before))]), pairs.map(([name, , after]) => [name, plain(home.run(after))]));
  });
});

test('IS55: a second file or id is still a usage error', async () => {
  await withHome(async (home) => {
    const got = [['import', 'one.json', 'two.json'], ['import', 'one.json', '--json', 'two.json'], ['receipt', 'r-one', 'r-two'], ['cursor', 'import', 'one.csv', '--json', 'two.csv']].map((args) => home.run(args).status);
    assert.deepEqual(got, [1, 1, 1, 1]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- IS57

test('IS57: quota says under its table how to get Claude limits, when they were asked for and none is stored', async () => {
  const line = words.noClaudeLimits;
  const shows = (home: Home, ...args: string[]): number => { const result = home.run(['quota', '--no-scan', ...args]); return (result.stdout + result.stderr).split('\n').filter((text) => text === line).length; };
  const got: Record<string, number> = {};
  await withHome(async (home) => {
    await home.withStore((store) => {
      plantUsage(store);
      store.database.run("DELETE FROM quotaObservations WHERE vendor = 'claude'");
    });
    Object.assign(got, { all: shows(home), claude: shows(home, '--vendor', 'claude'), codex: shows(home, '--vendor', 'codex'), json: shows(home, '--json'), csv: shows(home, '--csv'), ndjson: shows(home, '--ndjson') });
  });
  await withHome(async (home) => { await home.withStore(plantUsage); got.stored = shows(home); got.storedClaude = shows(home, '--vendor', 'claude'); });
  assert.deepEqual(got, { all: 1, claude: 1, codex: 0, json: 0, csv: 0, ndjson: 0, stored: 0, storedClaude: 0 });
});
