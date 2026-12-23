// Where an option may stand, and what the parser makes of it there. No run, no file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgv, UsageError } from './parser.js';

test('an option before the verb reads as it does after it, --help included', () => {
  for (const [before, after] of [
    [['--help', 'report'], ['report', '--help']], [['-h', '--store', 'a', 'doctor'], ['doctor', '-h', '--store', 'a']],
    [['--store', 'a', 'help'], ['help', '--store', 'a']], [['--quiet', 'help', 'scan'], ['help', 'scan', '--quiet']],
    [['--json', 'telemetry', 'show'], ['telemetry', 'show', '--json']], [['--no-scan', 'import', 'file'], ['import', 'file', '--no-scan']],
  ] as const) assert.deepEqual(parseArgv([...before]), parseArgv([...after]));
});

test('with no verb, only --json is refused of the options that may stand before one', () => {
  for (const args of [['--quiet'], ['--no-scan'], ['--store', 'a'], ['--store', 'a', '--help']]) assert.equal(parseArgv(args).kind, 'rootHelp');
  for (const args of [['--json'], ['--store'], ['--store', '--json'], ['--version', 'report'], ['--csv', 'report'], ['--no-scan', 'scan']]) assert.throws(() => parseArgv(args), UsageError, args.join(' '));
});

test('a file or an id may stand between options, and a value of an option is not taken for it', () => {
  assert.equal(parseArgv(['import', '--store', 'a', 'file', '--json']).file, 'file');
  assert.equal(parseArgv(['receipt', '--store', 'a', 'r-one', '--quiet']).id, 'r-one');
  assert.throws(() => parseArgv(['import', '--store', 'a']), UsageError);
  assert.throws(() => parseArgv(['report', 'r-one']), UsageError);
});

test('a filter beside --for belongs to the report, and beside an id alone it is refused', () => {
  assert.equal(parseArgv(['receipt', '--for', '--vendor', 'codex']).vendor, 'codex');
  assert.throws(() => parseArgv(['receipt', '--vendor', 'codex', 'r-one']), UsageError);
  assert.equal(parseArgv(['receipt', 'r-one', '--vendor', 'codex', '--help']).kind, 'verbHelp');
});

test('export takes one format, from any of the options that name one', () => {
  assert.deepEqual([[], ['--json'], ['--csv'], ['--ndjson', '--format', 'ndjson'], ['--format', 'html']].map((args) => parseArgv(['export', ...args]).format), ['json', 'json', 'csv', 'ndjson', 'html']);
  for (const args of [['--json', '--csv'], ['--format', 'html', '--json'], ['--tz', 'UTC'], ['--csv', '--full-session-ids']]) assert.throws(() => parseArgv(['export', ...args]), UsageError, args.join(' '));
});
