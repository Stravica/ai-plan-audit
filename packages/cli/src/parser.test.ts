import assert from 'node:assert/strict';
import test from 'node:test';
import * as parser from './parser.js';

const { parseArgv, UsageError } = parser;

test('parses a verb and global values', () => {
  const parsed = parseArgv(['doctor', '--json', '--quiet', '--store', './data']);
  assert.equal(parsed.kind, 'run');
  assert.equal(parsed.verb?.name, 'doctor');
  assert.equal(parsed.json, true);
  assert.equal(parsed.quiet, true);
  assert.equal(parsed.store, './data');
});

test('carries structured and manual help in the registry grammar', () => {
  assert.equal(parseArgv(['doctor', '--help']).kind, 'verbHelp');
  assert.equal(parseArgv(['help', 'doctor']).kind, 'manual');
  assert.equal(parseArgv(['help', 'doctor', '--store', './data']).store, './data');
});

test('ordinary telemetry excludes help, the statusline hook and bare version', () => {
  const isOrdinaryTelemetryCommand = (parser as unknown as {
    isOrdinaryTelemetryCommand?: (command: ReturnType<typeof parseArgv>) => boolean;
  }).isOrdinaryTelemetryCommand;
  assert.equal(typeof isOrdinaryTelemetryCommand, 'function');
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['sources'])), true);
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['version'])), true);
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['telemetry', 'status'])), false);
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['statusline'])), false);
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['--help'])), false);
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['sources', '--help'])), false);
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['help', 'sources'])), false);
  assert.equal(isOrdinaryTelemetryCommand?.(parseArgv(['--version'])), false);
});

test('rejects unknown verbs, flags and missing flag values', () => {
  assert.throws(() => parseArgv(['future']), UsageError);
  assert.equal(parseArgv(['version', '--check']).check, true);
  assert.throws(() => parseArgv(['update', '--apply']), UsageError);
  assert.throws(() => parseArgv(['doctor', '--store']), UsageError);
});

test('validates report and vendor flag values', () => {
  assert.equal(parseArgv(['report', '--by', 'model', '--tz', 'Europe/London']).by, 'model');
  assert.throws(() => parseArgv(['report', '--by', 'fortnight']), UsageError);
  assert.throws(() => parseArgv(['report', '--since', '7x']), UsageError);
  assert.throws(() => parseArgv(['report', '--tz', 'Not/AZone']), UsageError);
  assert.throws(() => parseArgv(['scan', '--vendor', 'other']), UsageError);
});

test('prices accepts its check flag and all reporting formats', () => {
  assert.equal(parseArgv(['prices', '--check', '--json', '--no-scan']).check, true);
  assert.equal(parseArgv(['prices', '--csv']).csv, true);
  assert.equal(parseArgv(['prices', '--ndjson']).ndjson, true);
});

test('HTML export accepts the explicit full session id form', () => {
  const parsed = parseArgv(['export', '--format', 'html', '--full-session-ids']) as unknown as { fullSessionIds?: boolean };
  assert.equal(parsed.fullSessionIds, true);
  assert.throws(() => parseArgv(['report', '--full-session-ids']), UsageError);
});

test('reconcile requires ccusage and validates fail and correction flags', () => {
  const parsed = parseArgv(['reconcile', '--ccusage', 'daily.json', '--fail-on', 'warn', '--correct-day', '2026-01-15',
    '--correct-model', 'claude-sonnet-4-5', '--correct-category', 'unknown', '--correct-tokens', '-2', '--reason', 'synthetic']);
  assert.equal(parsed.ccusage, 'daily.json');
  assert.equal(parsed.failOn, 'warn');
  assert.equal(parsed.correctTokens, -2);
  assert.equal(parseArgv(['reconcile', '--help']).kind, 'verbHelp');
  assert.equal(parseArgv(['help', 'reconcile']).kind, 'manual');
  assert.throws(() => parseArgv(['reconcile']), UsageError);
  assert.throws(() => parseArgv(['reconcile', '--ccusage', 'daily.json', '--fail-on', 'loud']), UsageError);
  assert.throws(() => parseArgv(['reconcile', '--ccusage', 'daily.json', '--correct-tokens', '1']), UsageError);
});

test('doctor accepts the shared fail threshold scale', () => {
  assert.equal(parseArgv(['doctor', '--fail-on', 'info']).failOn, 'info');
  assert.equal(parseArgv(['doctor', '--fail-on', 'warn']).failOn, 'warn');
  assert.equal(parseArgv(['doctor', '--fail-on', 'error']).failOn, 'error');
  assert.throws(() => parseArgv(['doctor', '--fail-on', 'loud']), UsageError);
});

test('import accepts exactly one file and only its registry flags', () => {
  assert.equal(parseArgv(['import', 'export.data']).file, 'export.data');
  assert.equal(parseArgv(['import', '--help']).kind, 'verbHelp');
  assert.equal(parseArgv(['help', 'import']).kind, 'manual');
  assert.throws(() => parseArgv(['import']), UsageError);
  assert.throws(() => parseArgv(['import', 'one', 'two']), UsageError);
  assert.throws(() => parseArgv(['import', '--dry-run', 'one']), UsageError);
});

test('cursor import accepts exactly one usage file', () => {
  const parsed = parseArgv(['cursor', 'import', 'usage.csv', '--json', '--quiet', '--store', './data']);
  assert.equal(parsed.verb?.name, 'cursor import');
  assert.equal(parsed.file, 'usage.csv');
  assert.equal(parsed.json, true);
  assert.equal(parseArgv(['cursor', 'import', '--help']).kind, 'verbHelp');
  assert.equal(parseArgv(['help', 'cursor', 'import']).kind, 'verbHelp');
  assert.throws(() => parseArgv(['cursor', 'import']), UsageError);
  assert.throws(() => parseArgv(['cursor', 'import', 'one.csv', 'two.csv']), UsageError);
});
