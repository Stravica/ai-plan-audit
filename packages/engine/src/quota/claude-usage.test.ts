// Code hygiene of the fetch's pieces that start no process; bound to no criterion.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { CLAUDE_USAGE_MARKER, claudeScopeText, claudeUsageObservations, claudeUsageRefusal, readClaudeLimit, readClaudeUsageOutput } from './claude-usage.js';

const session = { kind: 'session', percent: 4, resets_at: '2026-12-01T02:00:00+02:00', scope: null, severity: 'normal' };
const event = (report: unknown, extra: Record<string, unknown> = {}): string => JSON.stringify({ type: 'result', usage_report: report, ...extra });
const withLimits = (limits: unknown): string => event({ rate_limits: { limits } });
const read = (...lines: string[]): ReturnType<typeof readClaudeUsageOutput> => readClaudeUsageOutput(lines.join('\n'));

test('hygiene: a report that is null or not an object is passed over, and the search goes on', () => {
  for (const nothing of [null, 'text', 7, true, [session]]) {
    assert.equal(read(event(nothing)), 'noUsageReport', JSON.stringify(nothing));
    const found = read(event(nothing), withLimits([session]));
    assert.ok(typeof found !== 'string', `${JSON.stringify(nothing)}: ${String(found)}`);
    assert.equal(found.limits.length, 1);
  }
});

test('hygiene: the first report counts, and a later one does not mend what it lacks', () => {
  for (const first of [event({}), event({ rate_limits: null }), withLimits(null), withLimits({}), withLimits([])]) {
    assert.equal(read(first, withLimits([session])), 'noLimits', first);
  }
  assert.equal(read(withLimits([{ ...session, percent: 'x' }]), withLimits([session])), 'reportUnreadable');
});

test('hygiene: lines that are no JSON object are passed over, with either line ending', () => {
  const found = readClaudeUsageOutput(['', 'text', '{"cut": ', '[1]', 'null', withLimits([session]), ''].join('\r\n'));
  assert.ok(typeof found !== 'string');
  assert.deepEqual(found.limits, [{ windowLabel: '5h', windowMinutes: 300, scope: 'all-models', usedPercent: 4,
    resetsAt: '2026-12-01T00:00:00.000Z', severity: 'normal' }]);
});

test('hygiene: a scope that is neither absent nor an object cannot be read', () => {
  for (const absent of [null, undefined]) assert.equal(claudeScopeText(absent, 'all-models'), 'all-models');
  for (const wrong of ['all-models', '', 0, false, [], [{}]]) {
    assert.equal(claudeScopeText(wrong, 'all-models'), undefined, JSON.stringify(wrong));
    assert.equal(read(withLimits([{ ...session, scope: wrong }])), 'reportUnreadable', JSON.stringify(wrong));
  }
});

test('hygiene: the scope text names the model, then the surface, then what is not known', () => {
  const model = { display_name: 'Fable' };
  assert.equal(claudeScopeText({ model }, undefined), 'Fable');
  assert.equal(claudeScopeText({ model, surface: 'desktop', region: 'x' }, undefined), 'Fable / desktop / other');
  assert.equal(claudeScopeText({ surface: 'desktop' }, 'all-models'), 'all-models / desktop');
  assert.equal(claudeScopeText({ model: null, surface: null, region: null }, 'all-models'), 'all-models');
  assert.equal(claudeScopeText({ surface: 'desktop' }, undefined), undefined);
  for (const name of ['all-models', 'not stated', '', 'a'.repeat(65), 'a\u202eb', 'a\nb', 3]) {
    assert.equal(claudeScopeText({ model: { display_name: name } }, 'all-models'), undefined, JSON.stringify(name));
  }
  assert.equal(claudeScopeText({ model: { display_name: '\u{1f600}'.repeat(64) } }, undefined), '\u{1f600}'.repeat(64));
});

test('hygiene: a limit is read whole or not at all', () => {
  assert.equal(readClaudeLimit({ ...session, resets_at: '2026-12-01T00:00:00Z' })?.resetsAt, '2026-12-01T00:00:00.000Z');
  assert.equal(readClaudeLimit({ ...session, resets_at: undefined, severity: undefined })?.resetsAt, null);
  for (const reset of ['2026-12-01T00:00:00', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-01', '', 0]) {
    assert.equal(readClaudeLimit({ ...session, resets_at: reset }), undefined, JSON.stringify(reset));
  }
  for (const percent of [-0.1, Number.NaN, Number.POSITIVE_INFINITY, '4', null, undefined]) {
    assert.equal(readClaudeLimit({ ...session, percent }), undefined, String(percent));
  }
  for (const kind of ['spend', '5h', '7d', '', null, 'a\tb']) assert.equal(readClaudeLimit({ ...session, kind }), undefined, JSON.stringify(kind));
  for (const other of [null, 'session', [session]]) assert.equal(readClaudeLimit(other), undefined);
});

test('hygiene: a reading carries the fields of its limit and nothing else of the report', () => {
  const found = read(withLimits([{ ...session, group: 'g', is_active: true, secret: 'x' }]));
  assert.ok(typeof found !== 'string');
  const [row] = claudeUsageObservations(found.limits, 'machine', '2026-11-30T23:00:00.000Z');
  assert.deepEqual(Object.keys(row ?? {}).sort(), ['accountId', 'machineId', 'observedAt', 'quotaObservationId', 'resetsAt', 'scope', 'severity', 'source',
    'usedPercent', 'vendor', 'windowLabel', 'windowMinutes']);
  assert.equal(row?.source, 'claudeUsage');
});

test('hygiene: the environment is refused for a running fetch, several folders and a relative program, in that order', () => {
  const several = ['a', 'b'].join(path.delimiter);
  assert.equal(claudeUsageRefusal({}), undefined);
  assert.equal(claudeUsageRefusal({ [CLAUDE_USAGE_MARKER]: '1', CLAUDE_CONFIG_DIR: several }), 'alreadyRunning');
  assert.equal(claudeUsageRefusal({ CLAUDE_CONFIG_DIR: several, AIPLANAUDIT_CLAUDE: 'claude' }), 'severalConfigFolders');
  assert.equal(claudeUsageRefusal({ CLAUDE_CONFIG_DIR: `a${path.delimiter}`, AIPLANAUDIT_CLAUDE: 'claude' }), 'relativeProgram');
  assert.equal(claudeUsageRefusal({ AIPLANAUDIT_CLAUDE: path.resolve('claude') }), undefined);
});
