import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgv } from './parser.js';
import { findVerb, matchVerb } from './registry.js';
import { noticeLines } from './notice.js';

test('telemetry registry row owns the noun and all action forms', () => {
  const definition = findVerb('telemetry');
  assert.ok(definition);
  assert.deepEqual(definition.command, ['telemetry']);
  for (const form of ['telemetry status', 'telemetry show', 'telemetry off', 'telemetry on']) {
    assert.ok(definition.forms.some((candidate) => candidate.includes(form)), form);
  }
  assert.equal(matchVerb(['telemetry', 'show'])?.verb.name, 'telemetry');
  assert.equal((parseArgv(['telemetry', 'show', '--json']) as unknown as { telemetryAction: string }).telemetryAction, 'show');
  assert.equal((parseArgv(['telemetry']) as unknown as { telemetryAction: string }).telemetryAction, 'status');
});

test('first-run telemetry notice says sending is inert and names the off command', () => {
  const telemetryLine = noticeLines('/synthetic/store')[2] ?? '';
  assert.equal(telemetryLine, 'Telemetry sending is off in this build. The telemetry choice is on by default. View the aggregate payload with `aiplanaudit telemetry show`. Run `aiplanaudit telemetry off` to turn the choice off. This also clears queued snapshots.');
  assert.match(telemetryLine, /aiplanaudit telemetry off/);
  assert.doesNotMatch(telemetryLine, /aggregates are sent/);
});
