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

test('first-run telemetry notice carries the approved words and names the off command', () => {
  const telemetryLine = noticeLines('/synthetic/store')[2] ?? '';
  assert.equal(telemetryLine, "Telemetry is on by default but sends nothing on this first run. After ordinary command output, at most one send run per UTC day posts one snapshot for each UTC day (today and any kept days). `aiplanaudit telemetry show` prints exactly what would be sent. To stop, run `aiplanaudit telemetry off`, or set `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off`.");
  assert.match(telemetryLine, /aiplanaudit telemetry off/);
  assert.doesNotMatch(telemetryLine, /aggregates are sent/);
});

test('SC3: first-run notice copy and history lines say what the tool does, with the update-check line after the telemetry line', () => {
  const lines = noticeLines('/synthetic/store');
  assert.equal(lines[1], "It copies whole Cursor and Codex databases into the data folder under vendor-copies on your computer to read usage fields. Copies include Cursor message text, sign-in keys and account email, none saved to the store; the tool tries to remove each copy after reading. stderr reports failed removals with paths; stderr and `aiplanaudit doctor` report leftover counts, failures to open or list vendor-copies and run folders that cannot be opened.");
  // From the fourth line: the second candidate's CW-05, then the store line and the history line as they were.
  assert.deepEqual(lines.slice(3), [
    "Update checks are on by default, but this first run makes no update request. On later runs, automatic checks request one release file after ordinary command output, at most once every 24 hours. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`.",
    "Your local store is /synthetic/store.",
    "Each scan adds usage history and Codex scans add Codex quota history; no scheduler is installed, and `aiplanaudit statusline install`, unavailable on native Windows, adds Claude quota history (rate-limit percentages and reset times only). With no run and no statusline for longer than the clean-up window set by a vendor, history for that window is lost.",
  ]);
  assert.equal(lines.length, 6);
});
