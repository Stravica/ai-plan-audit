import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { findVerb, matchVerb, renderReadmeReference, verbRegistry } from './registry.js';
import { renderVerbHelp } from './help.js';

test('registry uses lower-case command words with forms, notes and examples', () => {
  for (const verb of verbRegistry) {
    assert.equal(verb.name, verb.command.join(' '));
    assert.ok(verb.command.every((token) => /^[a-z]+$/.test(token)));
    assert.ok(verb.forms.length > 0);
    assert.ok(verb.notes.length > 0);
    assert.ok(verb.examples.length > 0);
  }
});

test('matcher accepts registry-defined noun and verb groups without parser branches', () => {
  verbRegistry.push({
    name: 'sample show',
    command: ['sample', 'show'],
    summary: 'test-only grouped command',
    forms: ['aiplanaudit sample show'],
    flags: [],
    notes: ['test only'],
    examples: ['aiplanaudit sample show'],
  });
  try {
    assert.equal(matchVerb(['sample', 'show'])?.verb.name, 'sample show');
    assert.equal(matchVerb(['sample', 'show'])?.consumed, 2);
  } finally {
    verbRegistry.pop();
  }
});

test('README verb reference exactly matches the registry', async () => {
  const readme = await readFile('docs/reference.md', 'utf8');
  const start = '<!-- verb-reference:start -->\n';
  const end = '\n<!-- verb-reference:end -->';
  const actual = readme.slice(readme.indexOf(start) + start.length, readme.indexOf(end));
  assert.equal(actual, renderReadmeReference());
});

test('the scan reference names the record writers in one exact sentence', () => {
  assert.ok(findVerb('scan')?.notes.includes('The report, quota, rate, drift, prices and reconcile commands scan vendor files first unless --no-scan is passed. Scan and import write records using the same lock; update writes records from stored data without reading vendor files.'), 'the scan notes hold the record-writers sentence word for word');
});

test('statusline install manual explains safe config folder symlinks', () => {
  const verb = findVerb('statusline install');
  assert.ok(verb);
  const manual = renderVerbHelp(verb, './synthetic-store', true);
  assert.match(manual, /symbolic link/);
  assert.match(manual, /resolves inside the user home/);
  assert.match(manual, /same user/);
});

test('statusline install manual keeps extended attributes and ACLs only where the system cp can copy them', () => {
  const verb = findVerb('statusline install');
  assert.ok(verb);
  const manual = renderVerbHelp(verb, './synthetic-store', true);
  assert.match(manual, /Extended attributes and access-control entries are copied where the system cp supports them\. /);
});

test('doctor manual documents health, price, feed and fail thresholds', () => {
  const verb = findVerb('doctor');
  assert.ok(verb);
  const manual = renderVerbHelp(verb, './synthetic-store', true);
  assert.match(manual, /--fail-on <severity>/);
  assert.match(manual, /integrity/);
  assert.match(manual, /price snapshot/);
  assert.ok(manual.includes("This command requests the release file (10 second limit) and reports the result on the Feed line. With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable."), 'U-11: the doctor manual note');
});

test('long help flags keep a visible gap before their descriptions', () => {
  const verb = findVerb('reconcile');
  assert.ok(verb);
  const help = renderVerbHelp(verb, './synthetic-store');
  assert.doesNotMatch(help, /^\s+--[^\n>]+>\S/m);
  assert.match(help, /^\s+--correct-cost-micro-usd <n>\n\s{4,}apply a signed integer micro-USD correction$/m);
});

test('tracked files contain no en dash or em dash characters', () => {
  const result = spawnSync('git', ['grep', '-n', '-I', '-e', '\u2013', '-e', '\u2014', '--', '.'], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout);
});

test('help and the README verb reference carry the final copy-pass words', () => {
  const cases: Array<[number, string, string]> = [
    [69, "statusline install", "This command changes only the statusLine command in your Claude settings. It adds statusLine or creates settings.json if needed. In a terminal without --yes, it shows the change and asks before writing. With --yes, it writes without asking. It then shows the change. Without a terminal, writing requires --yes. It also writes its own install record and lock. statusline remove can delete a settings file created by install."],
    [70, "statusline install", "The edit is written to a new file beside the original, then renamed over it. File mode and ownership are preserved. Extended attributes and access-control entries are copied where the system cp supports them. Without a usable cp, the edit proceeds without those attributes and reports that they cannot be kept. If checking cp or copying attributes fails, nothing is written."],
    [71, "statusline install", "A settings.json symbolic link is kept and the edit goes to its target. The target must be an existing regular file inside your home folder. Its folder must have the same owner as your home folder. Every folder from the target to your home folder must prohibit group and other write access. Hard-linked targets are refused."],
    [73, "sources", "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them."],
    [74, "sources", "Without --account or --machine, imported billed figures replace local log counts within each imported span."],
    [75, "telemetry", "show telemetry data or change your telemetry choice"],
    [77, "telemetry", "Running telemetry without an action means telemetry status. The choice is on by default. With the choice on, telemetry status, telemetry on and bare telemetry queue at most one snapshot per UTC calendar day."],
    [77, "telemetry", "telemetry show prints every document the next send run would post, byte for byte, in send order with today built in UTC. It does not queue or send a snapshot."],
    [77, "telemetry", "telemetry off saves the off choice, clears queued snapshots and replaces the random install id."],
    [77, "telemetry", "With your choice on, at most one send run per UTC day after ordinary command output posts queued snapshots, one for each UTC day (today and any kept days). Telemetry commands never send snapshots."],
    [77, "telemetry", "With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, any telemetry command saves the off choice. After you unset the variable, the choice stays off until you run telemetry on. Setting either variable does not clear queued snapshots. Other commands except statusline also save the off choice."],
    [79, "export", "aiplanaudit export [--format <json|csv|ndjson|html>] [--all] [--full-session-ids] [reporting flags]"],
    [80, "export", "json (default), csv, ndjson or self-contained html"],
    [80, "export", "include machine and account ids in record formats"],
    [80, "export", "include all session rows with full session ids and machine ids in HTML report data"],
    [81, "export", "HTML output is written in pieces. With --full-session-ids, every session row is kept in embedded JSON."],
    [82, "export", "In HTML output, embedded report data omits session rows by default. With --full-session-ids, that data includes all session rows with full session ids and machine ids."],
    [83, "export", "Export output goes to stdout. To save it, use aiplanaudit export > usage.json. In Windows PowerShell 5.1, > writes UTF-16LE. In that version, Out-File -Encoding utf8 adds a byte-order mark. In PowerShell 7, > writes UTF-8 without a byte-order mark."],
    [86, "cursor import","Without --account or --machine, billed usage counts within each import span. Each span runs from the first event to the last, including both. Local Cursor logs count outside those spans. With --account or --machine, billed usage is excluded. Local Cursor logs then count both inside and outside imported spans."],
    [87, "cursor import", "The optional User, PR Author, Repo, PR Number, Cloud Agent ID and Automation ID cell values are not stored or printed. All non-User cells contribute to stored hashes."],
    [89, "update", "retry local raw events after reader upgrades"],
    [91, "update", "This command requests the release file (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable."],
    [93, "update", "After reading the release file, this command lists your raw events that newer readers could parse again."],
    [98, "version", "check for a newer version unless checks are off"],
    [99, "version", "The store schema number reflects the latest applied migration. The output says \"no store yet\" if the store is missing or its schema version is not an integer."],
    [100, "version", "After showing your version, this command may check for updates. It can write to your store when upgrading an older schema."],
    [101, "version", "With --check, this command requests the release file and reports any newer version (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable."],
    [103, "doctor", "This command requests the release file (10 second limit) and reports the result on the Feed line. With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable."],
  ];
  const reference = renderReadmeReference();
  for (const [n, name, words] of cases) {
    const verb = findVerb(name);
    assert.ok(verb, name);
    assert.ok(renderVerbHelp(verb, './synthetic-store', true).includes(words), `#${n} help: ${words}`);
    if (n !== 80 && n !== 98) assert.ok(reference.includes(words), `#${n} README: ${words}`);
  }
  assert.equal(reference.includes('<!--'), false);
});
