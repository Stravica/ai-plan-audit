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

test('first-run notice copy and history lines say what the tool does', () => {
  const lines = noticeLines('/synthetic/store');
  assert.equal(lines.length, 5);
  assert.equal(lines[1], "It copies whole Cursor and Codex databases into the data folder under vendor-copies on your computer to read usage fields. Copies include Cursor message text, sign-in keys and account email, none saved to the store; the tool tries to remove each copy after reading. stderr reports failed removals with paths; stderr and `aiplanaudit doctor` report leftover counts, failures to open or list vendor-copies and, on macOS and Linux, run folders that cannot be opened.");
  assert.equal(lines[4], "Each scan adds usage history and Codex scans add Codex quota history; no scheduler is installed, and `aiplanaudit statusline install`, unavailable on native Windows, adds Claude quota history (rate-limit percentages and reset times only). With no run and no statusline for longer than the clean-up window set by a vendor, history for that window is lost.");
});
