// UC9: the approved update-check words at their places, byte for byte, read from what a user receives: what the CLI
// prints through its entry point, the built bundle's source map (the build writes it; H2 only keeps it out of the
// tarball), the README and docs/. Never src. Every string below is carried by script from the approved words file
// (update-check-words.md); none is written here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
const claudeFixture = path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home');

// The new text of each entry.
const words: Record<string, string> = {
  "U-01": "check for a newer version unless checks are off",
  "U-02": "saves telemetry as off when you run any command except statusline",
  "U-03": "stops update checks; saves telemetry as off when you run any command except statusline",
  "U-04": "stops all update checks while set; saves no choice",
  "U-05": "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them.",
  "U-06": "With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, any telemetry command saves the off choice. After you unset the variable, the choice stays off until you run telemetry on. Setting either variable does not clear queued snapshots. Other commands except statusline also save the off choice.",
  "U-07": "This command requests the release file (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.",
  "U-08": "After reading the release file, this command lists your raw events that newer readers could parse again.",
  "U-09": "After showing your version, this command may check for updates. It can write to your store when upgrading an older schema.",
  "U-10": "With --check, this command requests the release file and reports any newer version (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.",
  "U-11": "This command requests the release file (10 second limit) and reports the result on the Feed line. With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.",
  "U-12": "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them",
  "U-13": "quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them",
  "U-14": "update-check.json records the check time and any newer version on your machine only, unless checks are off",
  "U-15": "None of your raw events need newer readers to be parsed again.",
  "U-16": "The release file was not read, so this command could not check which of your raw events newer readers could parse again.",
  "U-17": "AIPLANAUDIT_UPDATE_CHECK has turned update checks off.",
  "U-18": "DO_NOT_TRACK has turned update checks off.",
  "U-19": "AIPLANAUDIT_UPDATE_CHECK has turned update checks off.",
  "U-20": "DO_NOT_TRACK has turned update checks off.",
  "U-21": "An update check ran in the last 24 hours.",
  "U-22": "AI Plan Audit ${feed.version} requires Node ${feed.minNode} or newer; this machine is running Node ${process.versions.node}.",
  "U-23": "AI Plan Audit ${feed.version} is available.\nAI Plan Audit is current.",
  "U-24": "is available. Run npm install -g aiplanaudit to update.",
  "U-25": "The <code>prices --check</code> command makes network requests when you run it. After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set <code>AIPLANAUDIT_UPDATE_CHECK=off</code> or <code>DO_NOT_TRACK=1</code>.",
  "U-26": "By default, AI Plan Audit checks for a newer release at most once every 24 hours, after an ordinary command prints your output. On your first run, AI Plan Audit makes no daily update request and saves no record of a daily check. Daily checks start with your next ordinary command after you see the first-run notice. When you run `version --check`, `doctor` or `update`, each also checks unless you turn update checks off. Each check sends one plain request for `https://aiplanaudit.app/releases.json`. The request contains no install id, version, usage data or cookie. The version comparison happens on your machine. Cloudflare, which runs the site, sees your machine's IP address and the time of the request. The publisher keeps nothing from the request. The site's logs are off. The feed reader accepts only release metadata and reader version names. To stop all update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`. Checks stay off while either variable is set. Your update-check choice is not saved. Release feed test overrides must use HTTP with `127.0.0.1` or `[::1]`.",
  "U-27": "After each daily check, successful or failed, `update-check.json` beside your store records the check time and any newer version found on your machine only. With `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1` set, the file is not written. The file contains no usage, identity, path or vendor content.",
  "U-28": "`doctor` upgrades stores from any older version by writing under the store lock. It then opens the store read-only, runs `PRAGMA quick_check`, measures the database and SQLite sidecar file sizes, and reads aggregate counts. It also names unknown event kinds with their counts. It does not copy or expose stored event envelopes. Unless you turn update checks off, its feed line comes from one request for the release file, with a 10 second limit.",
  "U-29": "- Set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1` to stop update requests from every command. With either variable set, `version --check`, `doctor` and `update` report that update checks are off and name the variable. The `update` command still re-parses your local raw events. Your update-check choice is not saved. Update checks stay off only while you keep either variable set.",
  "U-30": "- quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request when you run it. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them.",
  "U-31": "- With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, any telemetry command saves the off choice. After you unset the variable, the choice stays off until you run telemetry on. Setting either variable does not clear queued snapshots. Other commands except statusline also save the off choice.",
  "U-32": "- This command requests the release file (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.",
  "U-33": "- After reading the release file, this command lists your raw events that newer readers could parse again.",
  "U-34": "- After showing your version, this command may check for updates. It can write to your store when upgrading an older schema.",
  "U-35": "- With --check, this command requests the release file and reports any newer version (10 second limit). With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.",
  "U-36": "- This command requests the release file (10 second limit) and reports the result on the Feed line. With AIPLANAUDIT_UPDATE_CHECK=off or DO_NOT_TRACK=1 set, it skips the request and names the variable.",
  "U-37": "The shipped price snapshot is local. Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot. `quota --fetch` starts Claude Code, which makes its own request to Anthropic.",
  "U-38": "The configured aggregate endpoint is `https://aiplanaudit.app/api/v1/aggregate`. Telemetry sending is on by default. The configured release feed is `https://aiplanaudit.app/releases.json`. By default, AI Plan Audit checks for updates at most once every 24 hours, after an ordinary command's output. You can stop telemetry with `aiplanaudit telemetry off`. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`. Test overrides for both endpoints must use loopback addresses.",
  "U-39": "When you run `update`, `version --check` or `doctor`, it makes one release file request with a 10 second limit unless you opt out. The daily request runs after ordinary command output, at most once per 24 hours, with a 2 second limit. On your first run, AI Plan Audit makes no daily update request and saves no record of a daily check. Daily checks start with your next ordinary command after you see the first-run notice. Set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1` to stop all update requests. The feed reader accepts only `schema`, `version`, `date`, `minNode`, `notesUrl` and `adapters`. `notesUrl` must use HTTPS on the product domain. The `adapters` manifest covers Claude Code, Codex and Cursor reader names. The feed reader refuses responses over 1 MiB. The daily check writes its state atomically to `update-check.json` beside your store at most once per 24 hours. The file holds the check time and any newer version found. Help, `--help`, bare `--version` and the statusline hook do not read or write this state.",
  "U-40": "`doctor` reads vendor location metadata, capture-failure counters and the local store. Its store integrity probe is `PRAGMA quick_check` on a read-only connection. It reports the packaged price snapshot age and the result of the update check. Unless you set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`, it makes one release file request with a 10 second limit. With either variable set, it makes no update request and names the variable that turned checks off.",
  "U-41": "Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. `quota --fetch` starts Claude Code, which makes its own request to Anthropic.",
  "U-42": "Telemetry has at most one send run per UTC day, posting one aggregate snapshot for each UTC day: today's and any kept ones, oldest first. After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`.",
  "U-43": "- **Update check:** Update checks are on by default. After ordinary command output, AI Plan Audit makes one plain request for `https://aiplanaudit.app/releases.json` at most once every 24 hours. It sends no install id, version, usage data or cookie. Cloudflare, which runs the site, sees your machine's IP address and the request time. The publisher keeps nothing from these requests. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`.",
};

// Each README or docs line of the words file, and the document it sits in.
const documentLines: Array<[string, string]> = [
  ["U-25", "README.md"],
  ["U-26", "docs/privacy.md"],
  ["U-27", "docs/privacy.md"],
  ["U-28", "docs/privacy.md"],
  ["U-29", "docs/reference.md"],
  ["U-30", "docs/reference.md"],
  ["U-31", "docs/reference.md"],
  ["U-32", "docs/reference.md"],
  ["U-33", "docs/reference.md"],
  ["U-34", "docs/reference.md"],
  ["U-35", "docs/reference.md"],
  ["U-36", "docs/reference.md"],
  ["U-37", "docs/reference.md"],
  ["U-38", "docs/reference.md"],
  ["U-39", "docs/reference.md"],
  ["U-40", "docs/reference.md"],
  ["U-41", "docs/data-sources.md"],
  ["U-42", "docs/data-sources.md"],
];

// The words file's update-check text at the base (whole entries, and the update-check half of each split one).
const stale: string[] = [
  "show that update checks are off in this build",
  "any telemetry command run with it set saves the off choice",
  "With DO_NOT_TRACK=1 or AIPLANAUDIT_TELEMETRY=off set, any telemetry command saves the off choice. After you unset the variable, the choice stays off until you run telemetry on. Setting either variable does not clear queued snapshots. Other commands do not save the off choice.",
  "Update checks are off in this build. This command makes no network request.",
  "This build does not check which raw events newer readers could retry.",
  "This command does not scan or use the network in this build. It can write to your store when upgrading an older schema.",
  "With --check, this command reports that update checks are off in this build. No network request is made.",
  "Update checks are off in this build. Doctor reports that state without a network request.",
  "Update checks are off in this build and make no network request",
  "Update checks are off in this build, so update-check.json is not written",
  "This build did not check which raw events could be parsed again with newer parsing code.",
  "Update checks are off in this build.",
  "The daily update check already ran.",
  "Update checks are off.",
  "Update checks are off in this build because `FEED_CHECK_ENABLED` is false. No flag, environment variable or file can change that. The configured release feed address is `https://aiplanaudit.app/releases.json`. The feed reader accepts only release metadata and reader version names. `update`, `version --check` and `doctor` make no release feed request. The daily check does not run, and `update-check.json` is not written. Release feed test overrides must use HTTP with `127.0.0.1` or `[::1]`.",
  "When tests enable the daily check, `update-check.json` beside the store records the check time. It also records the newer release version, if one exists. The file contains no usage, identity, path or vendor content.",
  "`doctor` upgrades stores from earlier test releases by writing under the store lock, then opens the store read-only, runs `PRAGMA quick_check`, measures the database and SQLite sidecar file sizes, and reads aggregate counts. It does not copy or expose stored event envelopes, and its feed line is a local stub that makes no network call.",
  "The shipped price snapshot is local. Network requests come from sending telemetry and from `prices --check`, when you run it. It reads the LiteLLM model price JSON at `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`. It also reads the models.dev API JSON at `https://models.dev/api.json`. Both sources are used only to check prices. Each source has a 25-second deadline and a 16 MiB response limit. A failed source is named on stderr in every output format. A recognised response must contain at least one shipped model. The command prints differences and does not change the snapshot.",
  "Update checks are off because `FEED_CHECK_ENABLED` is false.",
  "No flag, environment variable or file can enable update checks.",
  "`update`, `version --check` and `doctor` report that update checks are off without making a release feed request. The daily check does not run in this build. Tests can enable the feed reader. It accepts only `schema`, `version`, `date`, `minNode`, `notesUrl` and `adapters`. `notesUrl` must use HTTPS on the product domain. The `adapters` manifest covers Claude Code and Codex. It refuses bodies over 1 MiB and stops requests after 10 seconds. When tests enable the daily check, its state is written atomically to `update-check.json` beside the store. This happens at most once per 24 hours. Help, `--help`, bare `--version` and the statusline hook do not read or write this state.",
  "`doctor` reads vendor location metadata, capture-failure counters and the local store. Its store integrity probe is `PRAGMA quick_check` on a read-only connection. It reports the packaged price snapshot age and the inert feed state. It makes no network call while the feed switch is off.",
  "Network requests come from sending telemetry and from `prices --check`, when you run it.",
];

// A run of the CLI in a scratch home; the spawn helper switches the daily check off for every run here.
function run(args: string[], root: string, extra: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
    XDG_DATA_HOME: path.join(root, 'xdg-data'), CLAUDE_CONFIG_DIR: claudeFixture, CODEX_HOME: path.join(root, 'codex-empty'),
    AIPLANAUDIT_HOME: path.join(root, 'store') };
  delete environment.DO_NOT_TRACK;
  delete environment.AIPLANAUDIT_TELEMETRY;
  delete environment.AIPLANAUDIT_UPDATE_CHECK;
  const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv({ ...environment, ...extra }) });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const printedLines = (text: string): string[] => text.split('\n').map((line) => line.trim());
const helpVerbs = [['statusline', 'install'], ['statusline', 'remove'], ['statusline'], ['scan'], ['sources'], ['telemetry'],
  ['telemetry', 'status'], ['telemetry', 'show'], ['telemetry', 'off'], ['telemetry', 'on'], ['report'], ['quota'], ['rate'],
  ['drift'], ['prices'], ['reconcile'], ['receipt'], ['export'], ['cursor', 'import'], ['import'], ['update'], ['version'],
  ['doctor'], ['help']];
const shippedDocuments = async (): Promise<string[]> => ['README.md',
  ...(await readdir('docs')).filter((name) => name.endsWith('.md')).sort().map((name) => path.join('docs', name))];

// The source text the built bundle's source map carries for one shipped source file.
async function mappedSource(ending: string): Promise<string> {
  const map = JSON.parse(await readFile(path.join('packages', 'cli', 'dist', 'main.js.map'), 'utf8')) as { sources: string[]; sourcesContent?: string[] };
  // Each entry is relative to the map's own folder; resolved, it is a path from the repository root.
  const index = map.sources.findIndex((source) => path.posix.join('packages/cli/dist', source.replace(/\\/g, '/')).endsWith(ending));
  assert.ok(index >= 0, `the source map names no ${ending}`);
  return map.sourcesContent?.[index] ?? '';
}

// The description an environment line of the root help gives for a variable, or undefined when there is no such line.
function environmentLine(help: string, name: string): { index: number; description: string } | undefined {
  const lines = help.split('\n');
  const index = lines.findIndex((line) => line.trim().startsWith(`${name} `));
  if (index < 0) return undefined;
  return { index, description: (lines[index] ?? '').trim().slice(name.length).trim() };
}

test('UC9: the root help environment list carries U-02, U-03 and U-04, the new line after DO_NOT_TRACK=1', async () => {
  await withTempFolder(async (root) => {
    const help = run(['--help'], root);
    assert.equal(help.status, 0, help.stderr);
    assert.equal(environmentLine(help.stdout, 'AIPLANAUDIT_TELEMETRY=off')?.description, words['U-02'], 'U-02');
    const doNotTrack = environmentLine(help.stdout, 'DO_NOT_TRACK=1');
    assert.equal(doNotTrack?.description, words['U-03'], 'U-03');
    const updateCheck = environmentLine(help.stdout, 'AIPLANAUDIT_UPDATE_CHECK=off');
    assert.equal(updateCheck?.description, words['U-04'], 'U-04');
    assert.equal(updateCheck?.index, (doNotTrack?.index ?? -2) + 1, 'U-04 is not the line after DO_NOT_TRACK=1');
  });
});

test('UC9: verb help carries the update-check notes and the --check flag (U-01, U-05 to U-11)', async () => {
  await withTempFolder(async (root) => {
    const notes: Array<[string[], string[]]> = [
      [['sources'], ['U-05']], [['telemetry'], ['U-06']], [['update'], ['U-07', 'U-08']], [['version'], ['U-09', 'U-10']], [['doctor'], ['U-11']],
    ];
    for (const [verb, entries] of notes) {
      const manual = run(['help', ...verb], root);
      assert.equal(manual.status, 0, manual.stderr);
      for (const entry of entries) assert.ok(printedLines(manual.stdout).includes(words[entry] ?? ''), `${entry} help ${verb.join(' ')}: ${words[entry]}`);
    }
    const version = run(['help', 'version'], root);
    assert.ok(printedLines(version.stdout).some((line) => /^--check\s/.test(line) && line.replace(/^--check\s+/, '') === words['U-01']),
      `U-01: the --check flag line: ${version.stdout}`);
  });
});

test('UC9: sources prints the network summary and the update-check named file in text and JSON (U-12, U-13, U-14)', async () => {
  await withTempFolder(async (root) => {
    const text = run(['sources'], root);
    assert.equal(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes(`Network endpoints: ${words['U-12']}\n`), 'U-12: the Network endpoints line');
    assert.ok(printedLines(text.stdout).includes(words['U-14'] ?? ''), 'U-14: the named file line');
    const json = run(['sources', '--json'], root);
    assert.equal(json.status, 0, json.stderr);
    const document = JSON.parse(json.stdout) as { networkSummary: string; namedFiles: string[] };
    assert.equal(document.networkSummary, words['U-13'], 'U-13: networkSummary');
    assert.ok(document.namedFiles.includes(words['U-14'] ?? ''), 'U-14: namedFiles');
  });
});

test('UC9: with an opt-out set, version --check, doctor and update print the off detail naming the variable, and update the feed-not-read line (U-16, U-17, U-18)', async () => {
  await withTempFolder(async (root) => {
    for (const [variable, value, entry] of [['AIPLANAUDIT_UPDATE_CHECK', 'off', 'U-17'], ['DO_NOT_TRACK', '1', 'U-18']] as const) {
      const extra = { [variable]: value };
      const version = run(['version', '--check'], root, extra);
      assert.ok(version.stdout.split('\n').includes(`Update: ${words[entry]}`), `${entry} version --check: ${version.stdout}`);
      const doctor = run(['doctor'], root, extra);
      assert.ok(doctor.stdout.split('\n').includes(`Feed: ${words[entry]}`), `${entry} doctor`);
      const update = run(['update'], root, extra);
      const lines = update.stdout.split('\n');
      assert.ok(lines.includes(`Feed: ${words[entry]}`), `${entry} update`);
      assert.ok(lines.includes(words['U-16'] ?? ''), `U-16 update with ${variable} set: ${update.stdout}`);
    }
  });
});

test('UC9: the details no command prints, and the kept found-version words, are in the shipped bundle (U-19 to U-24)', async () => {
  const update = await mappedSource('engine/src/update/index.ts');
  for (const entry of ['U-19', 'U-20', 'U-21', 'U-22']) assert.ok(update.includes(words[entry] ?? ''), `${entry}: ${words[entry]}`);
  for (const line of (words['U-23'] ?? '').split('\n')) assert.ok(update.includes(line), `U-23: ${line}`);
  const verb = await mappedSource('cli/src/verbs/update.ts');
  for (const entry of ['U-15', 'U-16', 'U-24']) assert.ok(verb.includes(words[entry] ?? ''), `${entry}: ${words[entry]}`);
});

test('SC2, UC9: every README and docs line of the words file is in its document, byte for byte (U-25 to U-42)', async () => {
  const missing: string[] = [];
  for (const [entry, file] of documentLines) {
    const lines = (await readFile(file, 'utf8')).split('\n');
    if (!lines.includes(words[entry] ?? '')) missing.push(`${entry} ${file}`);
  }
  assert.deepEqual(missing, []);
  // U-29 is a new bullet after the DO_NOT_TRACK=1 bullet of the reference page's environment list.
  const reference = (await readFile('docs/reference.md', 'utf8')).split('\n');
  const at = reference.indexOf(words['U-29'] ?? '');
  assert.ok(at > 0 && (reference[at - 1] ?? '').startsWith('- With `DO_NOT_TRACK=1` set,'), 'U-29 is not the bullet after DO_NOT_TRACK=1');
});

test('UC9: no printed string or shipped file still says update checks are off', async () => {
  await withTempFolder(async (root) => {
    const printed: string[] = [run(['--help'], root).stdout];
    for (const verb of helpVerbs) printed.push(run(['help', ...verb], root).stdout);
    for (const command of [['sources'], ['sources', '--json'], ['version', '--check'], ['doctor'], ['update']]) printed.push(run(command, root).stdout);
    const found: string[] = [];
    const printedText = printed.join('\n');
    for (const line of stale) if (printedText.includes(line)) found.push(`printed: ${line.slice(0, 80)}`);
    const files: Array<[string, string]> = [];
    for (const folder of [path.join('packages', 'cli', 'bin'), path.join('packages', 'cli', 'dist')]) {
      for (const name of (await readdir(folder)).sort()) {
        const text = await readFile(path.join(folder, name), 'utf8');
        files.push([path.join(folder, name), name.endsWith('.map') ? (JSON.parse(text) as { sourcesContent?: string[] }).sourcesContent?.join('\n') ?? '' : text]);
      }
    }
    for (const file of await shippedDocuments()) files.push([file, await readFile(file, 'utf8')]);
    for (const [file, text] of files) {
      for (const line of stale) if (text.includes(line)) found.push(`${file}: ${line.slice(0, 80)}`);
      // BUILD spec B5: the placeholder marker on the daily check's detail goes with the old words.
      if (text.includes('// PLACEHOLDER COPY')) found.push(`${file}: // PLACEHOLDER COPY`);
    }
    assert.deepEqual(found, []);
  });
});
