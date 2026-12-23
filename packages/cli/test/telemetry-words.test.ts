// T10: the approved telemetry words at their places, byte for byte, and no shipped line still saying sending is off.
// Strings from the CLI (notice, help, telemetry, sources) are read from what the CLI prints through its entry point;
// README and docs lines are read from the shipped documents. Each string is the words file's, carried unchanged.
// The second candidate's words file gives CW-02 and the changed W-09 and W-23; the telemetry sentence W-09 held is in CW-02.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const claudeFixture = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home');

function run(args: string[], root: string): { status: number | null; stdout: string; stderr: string } {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
    XDG_DATA_HOME: path.join(root, 'xdg-data'), CLAUDE_CONFIG_DIR: claudeFixture, CODEX_HOME: path.join(root, 'codex-empty'),
    AIPLANAUDIT_HOME: path.join(root, 'store') };
  delete environment.DO_NOT_TRACK;
  delete environment.AIPLANAUDIT_TELEMETRY;
  const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(environment) });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const printedLines = (text: string): string[] => text.split('\n').map((line) => line.trim());

const W01 = "Telemetry is on by default but sends nothing on this first run. After ordinary command output, at most one send run per UTC day posts one snapshot for each UTC day (today and any kept days). `aiplanaudit telemetry show` prints exactly what would be sent. To stop, run `aiplanaudit telemetry off`, or set `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off`.";
const W02_HEADER = "These are all documents your next send run would post, byte for byte, oldest day first, with today defined in UTC.";
const W03 = "Your telemetry choice is on. At most one send run per UTC day posts one snapshot for each UTC day (today and any kept days) after ordinary command output, never by telemetry commands.";
const W05 = "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them.";
const W05_UPDATE_HALF = "The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them.";
const W06 = "With your choice on, at most one send run per UTC day after ordinary command output posts queued snapshots, one for each UTC day (today and any kept days). Telemetry commands never send snapshots.";
const W07 = "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them";
const W07_UPDATE_HALF = "The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them";
const W08 = "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them";
const W08_UPDATE_HALF = "The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them";
const X07 = "telemetry show prints every document the next send run would post, byte for byte, in send order with today built in UTC. It does not queue or send a snapshot.";
const X09 = "Like sending telemetry, --check uses the network: it compares with LiteLLM and models.dev and does not change the snapshot.";

// Each README or docs line of the words file: [entry, file, the whole new line].
const documentLines: Array<[string, string, string]> = [
  ["W-09", "README.md", "The <code>prices --check</code> command makes network requests when you run it. After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set <code>AIPLANAUDIT_UPDATE_CHECK=off</code> or <code>DO_NOT_TRACK=1</code>."],
  ["CW-02", "README.md", "Telemetry is on by default and starts sending on a later run, after you have seen the first-run notice. Telemetry has at most one send run per UTC day, posting one aggregate snapshot for each UTC day: today's and any kept ones, oldest first. To stop telemetry, run `aiplanaudit telemetry off`, or set `AIPLANAUDIT_TELEMETRY=off` or `DO_NOT_TRACK=1`. `aiplanaudit telemetry show` prints exactly what the next send run would post, without sending it."],
  ["W-10", "docs/reference.md", "With the telemetry choice on, `telemetry status`, `telemetry on` and bare `telemetry` can queue at most one snapshot per UTC calendar day. With telemetry on, queued snapshots are sent at most once per UTC day, after an ordinary command prints its output."],
  ["W-11", "docs/reference.md", "Run `aiplanaudit telemetry show` to view every document the next send run would post, in send order. Today's snapshot is built in UTC. This command does not queue or send a snapshot. With telemetry on, sending runs at most once per UTC day after an ordinary command's output, posting one snapshot for each UTC day: today's and any kept ones, oldest first. `aiplanaudit telemetry off` saves the off choice, clears queued snapshots and replaces the random install id."],
  ["W-12", "docs/reference.md", "- quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them."],
  ["W-13", "docs/reference.md", "- With your choice on, at most one send run per UTC day after ordinary command output posts queued snapshots, one for each UTC day (today and any kept days). Telemetry commands never send snapshots."],
  ["W-14", "docs/reference.md", "The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. Telemetry sending is on by default. The configured release feed is `https://aiplanaudit.app/releases.json`. By default, AI Plan Audit checks for updates at most once every 24 hours, after an ordinary command's output. You can stop telemetry with `aiplanaudit telemetry off`. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`. Test overrides for both endpoints must use loopback addresses."],
  ["W-15", "docs/privacy.md", "Telemetry choice is on by default. By default, ordinary commands (excluding `telemetry` and `statusline`) start at most one send run per UTC day after their output, posting one snapshot for each UTC day: today's and any kept ones, oldest first. Sending starts only after the notice has been shown on an earlier run. To stop sending, run `aiplanaudit telemetry off`, or set `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off`."],
  ["W-16", "docs/privacy.md", "With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. After their output, ordinary commands (excluding `telemetry` and `statusline`) can queue snapshots and start at most one send run per UTC day, posting one snapshot for each UTC day: today's and any kept ones, oldest first. Queued snapshots stay in `telemetry-queue.json` beside the store. Run `telemetry show` to view every document the next send run would post, byte for byte and in send order. It builds today's snapshot in UTC. It does not queue or send a snapshot."],
  ["W-17", "docs/privacy.md", "The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. With telemetry on, an ordinary command can send an aggregate snapshot after printing its output. When you run `prices --check`, it makes network requests to check prices. It reads the public LiteLLM model price JSON and models.dev API JSON to check prices. Neither response is stored. Each response is limited to 16 MiB and 25 seconds. `quota --fetch` starts Claude Code, which makes its own request to Anthropic. Cursor is read from local files only, with no network call."],
  ["W-18", "docs/privacy.md", "Your install id is a random id created on your machine and kept in your local store. Each snapshot includes it, linking daily snapshots from your installation. It contains nothing that names you. Running `aiplanaudit telemetry off` replaces it."],
  ["W-19", "docs/privacy.md", "The publisher stores neither your IP address nor request headers. The site's own code forwards only the request body and its content type to the receiving service. Cloudflare adds headers, including a two-letter country code, but none contains your IP address. The receiving service does not read, store or log these headers. Cloudflare processes your connection, including your IP address, to deliver the request."],
  ["W-20", "docs/privacy.md", "Snapshots received from your installation are kept in Cloudflare D1 in Europe, with one row per day. Cloudflare runs this storage as a service provider."],
  ["W-21", "docs/privacy.md", "Each row from your installation is kept for 13 months, then deleted by a daily job."],
  ["W-22", "docs/privacy.md", "Running `aiplanaudit telemetry off` stops sending and replaces the install id on your machine. It does not delete snapshots already received, which remain under the old id until their 13 months end."],
  ["W-23", "docs/privacy.md", "Stravica Works Ltd, the publisher, is the controller responsible for your telemetry data. Write to hello@stravica.ai with questions or requests about your telemetry data."],
  ["W-24", "docs/data-sources.md", "Telemetry has at most one send run per UTC day, posting one aggregate snapshot for each UTC day: today's and any kept ones, oldest first. After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`."],
  ["W-25", "docs/telemetry-fields.md", "Telemetry choice is on by default. With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Ordinary commands also queue snapshots after their output, with at most one send run per UTC day posting one snapshot for each UTC day: today's and any kept ones, oldest first. The queue is stored in `telemetry-queue.json` beside your store. Run `telemetry show` to view every document the next send run would post, in send order, with today's snapshot built in UTC. It does not queue or send a snapshot. `telemetry off` saves the off choice, clears queued snapshots and replaces the random install id."],
  ["W-26", "docs/telemetry-fields.md", "The queue keeps `calendarDay` beside each payload to enforce the limit of one snapshot per UTC calendar day. The queue contains no clock time. With telemetry on, sending runs at most once per UTC day and posts one queued snapshot for each UTC day: today's and any kept ones, oldest first."],
  ["W-29", "docs/privacy.md", "Your snapshots are not sold. They are not shared with anyone else."],
  ["X-01", "docs/data-sources.md", "Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. `quota --fetch` starts Claude Code, which makes its own request to Anthropic."],
  ["X-02", "docs/reference.md", "The shipped price snapshot is local. Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot. `quota --fetch` starts Claude Code, which makes its own request to Anthropic."],
  ["X-03", "docs/privacy.md", "With `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice in `telemetry-choice.json`. Setting either variable leaves queued snapshots in place. With either variable set, commands other than `telemetry` and `statusline` also save the off choice in `telemetry-choice.json`. After you unset the variable, the choice stays off until you run `telemetry on`."],
  ["X-04", "docs/reference.md", "- With `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice. With this variable set, any command except `telemetry` or `statusline` also saves the off choice and sends no telemetry. Setting the variable does not clear queued snapshots. After you unset the variable, the choice stays off until you run `aiplanaudit telemetry on`. POSIX: `AIPLANAUDIT_TELEMETRY=off aiplanaudit telemetry status`. PowerShell: `$env:AIPLANAUDIT_TELEMETRY = \"off\"; aiplanaudit telemetry status`."],
  ["X-05", "README.md", "- [Privacy](https://github.com/Stravica/ai-plan-audit/blob/HEAD/docs/privacy.md): What your store, exports and telemetry contain."],
  ["X-06", "docs/data-sources.md", "[Privacy](privacy.md) covers your store, exports and telemetry."],
  ["X-08", "docs/reference.md", "- telemetry show prints every document the next send run would post, byte for byte, in send order with today built in UTC. It does not queue or send a snapshot."],
  ["X-10", "docs/reference.md", "- Like sending telemetry, --check uses the network: it compares with LiteLLM and models.dev and does not change the snapshot."],
];
// The update-check half of each split README or docs line, as the update-check words file gives it (U-25, U-30,
// U-38 in its two sentences, U-42).
const documentHalves: Array<[string, string, string]> = [
  ["W-09", "README.md", "After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set <code>AIPLANAUDIT_UPDATE_CHECK=off</code> or <code>DO_NOT_TRACK=1</code>."],
  ["W-12", "docs/reference.md", "The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them."],
  ["W-14", "docs/reference.md", "By default, AI Plan Audit checks for updates at most once every 24 hours, after an ordinary command's output."],
  ["W-14", "docs/reference.md", "To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`."],
  ["W-24", "docs/data-sources.md", "After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`."],
];
// The words list's strings as they read at the base: none may still be printed or shipped.
const stalePrinted: string[] = [
  "Telemetry sending is off in this build. The telemetry choice is on by default. View the aggregate payload with `aiplanaudit telemetry show`. Run `aiplanaudit telemetry off` to turn the choice off. This also clears queued snapshots.",
  "Telemetry choice is on. Sending remains off in this build.",
  "prices --check makes a network request when you run it. Telemetry sending and update checks are off in this build.",
  "Sending is off in this build. Queued snapshots stay local.",
  "prices --check makes a network request. Telemetry sending and update checks are off in this build",
  "telemetry show prints the earliest queued snapshot, or an aggregate payload built from your store if the queue is empty. It does not queue or send a snapshot.",
  "--check is the only network path: it compares with LiteLLM and models.dev and does not change the snapshot.",
  "This telemetry data stays local in this build.",
  "send switch",
];
const staleDocuments: string[] = [
  "The only live product network call is <code>prices --check</code>, when you run it. Telemetry sending and update checks are off in this build.",
  "With the telemetry choice on, `telemetry status`, `telemetry on` and bare `telemetry` can queue at most one snapshot per UTC calendar day. Sending is off in this build.",
  "Run `aiplanaudit telemetry show` to view the earliest queued snapshot. If the queue is empty, it builds an aggregate payload from your store. This command does not queue or send a snapshot. Sending is off in this build. `aiplanaudit telemetry off` saves the off choice, clears queued snapshots and replaces the random install id.",
  "- prices --check makes a network request when you run it. Telemetry sending and update checks are off in this build.",
  "- Sending is off in this build. Queued snapshots stay local.",
  "The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. Sending is off because `TELEMETRY_SEND_ENABLED` is false. The configured release feed is `https://aiplanaudit.app/releases.json`. Update checks are off because `FEED_CHECK_ENABLED` is false. No flag, environment variable or file can enable either. Test overrides for both endpoints must use loopback addresses.",
  "Telemetry choice is on by default. Sending is off in this build because `TELEMETRY_SEND_ENABLED` is false. No flag, environment variable or file can enable sending.",
  "With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Queued snapshots stay in `telemetry-queue.json` beside the store. Run `telemetry show` to view the earliest queued snapshot. If the queue is empty, it shows a payload built from your store. It does not queue or send a snapshot.",
  "The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. This build sends no aggregate data. The only live product network call is `prices --check`, when you run it. It reads the public LiteLLM model price JSON and models.dev API JSON to check prices. Neither response is stored. Each response is limited to 16 MiB and 25 seconds. Cursor is read from local files only, with no network call.",
  "Telemetry sending and update checks are off in this build.",
  "Telemetry choice is on by default. With the choice on, `telemetry status`, `telemetry on` and bare `telemetry` queue at most one snapshot per UTC calendar day. Other commands do not queue snapshots in this build. Sending is off, so queued snapshots stay in `telemetry-queue.json` beside `store.db`. Run `telemetry show` to view the earliest queued snapshot, or a payload built from your store if the queue is empty. It does not queue or send a snapshot. `telemetry off` saves the off choice, clears queued snapshots and replaces the random install id.",
  "The queue keeps `calendarDay` beside each payload to enforce the limit of one snapshot per UTC calendar day. The queue contains no clock time. Nothing is sent in this build.",
  "The only live product network call is `prices --check`, when you run it.",
  "The shipped price snapshot is local. The only live product network call is `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot.",
  "With `DO_NOT_TRACK=1` or `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice in `telemetry-choice.json`. Setting either variable leaves queued snapshots in place. Other commands do not save the off choice. After you unset the variable, the choice stays off until you run `telemetry on`.",
  "- With `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice. Other commands do not save the off choice. Setting the variable does not clear queued snapshots. After you unset the variable, the choice stays off until you run `aiplanaudit telemetry on`. POSIX: `AIPLANAUDIT_TELEMETRY=off aiplanaudit telemetry status`. PowerShell: `$env:AIPLANAUDIT_TELEMETRY = \"off\"; aiplanaudit telemetry status`.",
  "- [Privacy](https://github.com/Stravica/ai-plan-audit/blob/HEAD/docs/privacy.md): What the store and exports contain.",
  "[Privacy](privacy.md) covers the store and exports.",
  "- telemetry show prints the earliest queued snapshot, or an aggregate payload built from your store if the queue is empty. It does not queue or send a snapshot.",
  "- --check is the only network path: it compares with LiteLLM and models.dev and does not change the snapshot.",
];

const helpVerbs = [['statusline', 'install'], ['statusline', 'remove'], ['statusline'], ['scan'], ['sources'], ['telemetry'],
  ['telemetry', 'status'], ['telemetry', 'show'], ['telemetry', 'off'], ['telemetry', 'on'], ['report'], ['quota'], ['rate'],
  ['drift'], ['prices'], ['reconcile'], ['receipt'], ['export'], ['cursor', 'import'], ['import'], ['update'], ['version'],
  ['doctor'], ['help']];
const shippedDocuments = async (): Promise<string[]> => ['README.md',
  ...(await readdir('docs')).filter((name) => name.endsWith('.md')).sort().map((name) => path.join('docs', name))];

test('T10: the first-run notice prints the approved telemetry entry (W-01)', async () => {
  await withTempFolder(async (root) => {
    const first = run(['scan', '--json'], root);
    assert.equal(first.status, 0, first.stderr);
    assert.ok(first.stderr.includes(`${W01}\n`), first.stderr);
  });
});

test('T10: telemetry show, telemetry on and telemetry status print the approved words (W-02, W-03)', async () => {
  await withTempFolder(async (root) => {
    const shown = run(['telemetry', 'show'], root);
    assert.equal(shown.status, 0, shown.stderr);
    assert.ok(shown.stdout.startsWith(`${W02_HEADER}\n`), shown.stdout.slice(0, 200));
    const on = run(['telemetry', 'on'], root);
    assert.equal(on.status, 0, on.stderr);
    assert.equal(on.stdout, `${W03}\n`);
  });
});

test('T10: help notes for sources, telemetry and prices carry the approved words (W-05, W-06, X-07, X-09)', async () => {
  await withTempFolder(async (root) => {
    for (const [verb, notes] of [['sources', [W05]], ['telemetry', [W06, X07]], ['prices', [X09]]] as const) {
      const manual = run(['help', verb], root);
      assert.equal(manual.status, 0, manual.stderr);
      for (const note of notes) assert.ok(printedLines(manual.stdout).includes(note), `help ${verb}: ${note}`);
    }
    assert.ok(W05.endsWith(` ${W05_UPDATE_HALF}`), 'the sources help note ends with its update-check half');
  });
});

test('T10: sources prints the approved network summary in text and JSON (W-07, W-08)', async () => {
  await withTempFolder(async (root) => {
    const text = run(['sources'], root);
    assert.equal(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes(`Network endpoints: ${W07}\n`), text.stdout);
    assert.ok(W07.endsWith(` ${W07_UPDATE_HALF}`));
    const json = run(['sources', '--json'], root);
    assert.equal(json.status, 0, json.stderr);
    const summary = (JSON.parse(json.stdout) as { networkSummary: string }).networkSummary;
    assert.equal(summary, W08);
    assert.ok(summary.endsWith(` ${W08_UPDATE_HALF}`));
  });
});

test('SC2, SC4, T10: every README and docs line of the words file is in its document, byte for byte (W-09 to W-26, W-29, X-01 to X-06, X-08, X-10, CW-02)', async () => {
  for (const [entry, file, half] of documentHalves) {
    const line = documentLines.find(([id]) => id === entry)?.[2] ?? '';
    assert.ok(line.includes(half) && (await readFile(file, 'utf8')).includes(half), `${entry} ${file} update-check half: ${half}`);
  }
  // Every missing line is named, so one entry never hides another.
  const missing: string[] = [];
  for (const [entry, file, line] of documentLines) {
    const lines = (await readFile(file, 'utf8')).split('\n');
    if (!lines.includes(line)) missing.push(`${entry} ${file}: ${line.slice(0, 80)}`);
  }
  assert.deepEqual(missing, []);
});

test('T10: no printed string or shipped document line still says sending is off', async () => {
  await withTempFolder(async (root) => {
    const printed: string[] = [];
    const notice = run(['scan', '--json'], root);
    printed.push(notice.stderr);
    printed.push(run(['--help'], root).stdout);
    for (const words of helpVerbs) printed.push(run(['help', ...words], root).stdout);
    for (const words of [['telemetry'], ['telemetry', 'status'], ['telemetry', 'show'], ['telemetry', 'on'], ['telemetry', 'status', '--json'], ['sources'], ['sources', '--json']]) {
      printed.push(run(words, root).stdout);
    }
    const printedText = printed.join('\n');
    for (const stale of stalePrinted) assert.equal(printedText.includes(stale), false, `the CLI still prints: ${stale}`);
    for (const file of await shippedDocuments()) {
      const text = await readFile(file, 'utf8');
      for (const stale of staleDocuments) assert.equal(text.includes(stale), false, `${file} still says: ${stale.slice(0, 100)}`);
    }
  });
});

// T10.1: one check over every file the CLI package ships (bin and dist, including the source map) and every docs page
// and the README, against the phrase set the words job found the stale lines by. A line passes only when every
// stale phrase on it sits inside a fragment on the allow-list, each named with why it is kept.
const stalePhrases = ['off in this build', 'in this build', 'sending is off', 'sending remains off', 'stays local', 'sends no',
  'nothing is sent', 'only live product network call', 'only network path', 'send switch', 'not yet', 'later release'];
const allowList: Array<[string, string]> = [
  [W05_UPDATE_HALF, 'the update-check words file: the update-check half of U-05, U-12, U-13 and U-30 (W-05, W-07, W-08 and W-12)'],
  ["'not yet'", 'reader status value (the source map)'],
  ['"not yet"', 'reader status value (the bundle)'],
  ['not yet on a real machine', 'Windows support note: not about telemetry'],
  ['Telemetry is on by default but sends nothing on this first run.', 'the words file: W-01, the first-run notice; its first sentence is the approved telemetry default'],
  ['With this variable set, any command except `telemetry` or `statusline` also saves the off choice and sends no telemetry.', 'the words file: X-04, the reference page AIPLANAUDIT_TELEMETRY bullet; its second sentence is the approved off rule'],
  [W07_UPDATE_HALF, 'the update-check words file: the update-check half of U-12 and U-13 (W-07 and W-08, the sources network summary), no closing period'],
  ['Unrecognised AIPLANAUDIT_TELEMETRY value: nothing is sent this run, and the saved telemetry setting is now off. Use off to keep it off; to turn it on, set AIPLANAUDIT_TELEMETRY=on, then run aiplanaudit telemetry on.', 'the words file: BX-03, the line on an unrecognised AIPLANAUDIT_TELEMETRY value; its first sentence is the approved off rule'],
];

async function shippedFiles(): Promise<Array<[string, string]>> {
  const files: Array<[string, string]> = [];
  for (const folder of [path.join('packages', 'cli', 'bin'), path.join('packages', 'cli', 'dist')]) {
    for (const name of (await readdir(folder)).sort()) {
      const file = path.join(folder, name);
      const text = await readFile(file, 'utf8');
      files.push([file, name.endsWith('.map') ? (JSON.parse(text) as { sourcesContent?: string[] }).sourcesContent?.join('\n') ?? '' : text]);
    }
  }
  for (const file of await shippedDocuments()) files.push([file, await readFile(file, 'utf8')]);
  return files;
}

test('T10.1: no shipped file or docs line matches a stale phrase outside the allow-list', async () => {
  const offending: string[] = [];
  const files = await shippedFiles();
  assert.ok(files.some(([file]) => file.endsWith('.js') && file.includes('dist')), 'no built CLI bundle to check');
  for (const [file, text] of files) {
    text.split('\n').forEach((line, index) => {
      let rest = line;
      for (const [fragment] of allowList) rest = rest.split(fragment).join(' ');
      const lower = rest.toLowerCase();
      const found = stalePhrases.filter((phrase) => lower.includes(phrase));
      if (found.length > 0) offending.push(`${file}:${index + 1} [${found.join(', ')}] ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(offending, []);
});
