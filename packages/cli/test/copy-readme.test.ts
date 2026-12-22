import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';

const script = path.resolve('packages', 'cli', 'scripts', 'copy-readme.mjs');

function run(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

test('copy-readme copies the source README byte for byte', async () => {
  await withTempFolder(async (root) => {
    const source = path.join(root, 'README.md');
    const target = path.join(root, 'package', 'README.md');
    const bytes = Buffer.concat([
      Buffer.from('\ufeff# Title\r\ncafé, naïve\n', 'utf8'),
      Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a, 0xc3]),
    ]);
    await writeFile(source, bytes);
    await mkdir(path.dirname(target));
    const result = run([source, target]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(bytes.equals(await readFile(target)));
  });
});

test('copy-readme fails naming the path when the source README is missing', async () => {
  await withTempFolder(async (root) => {
    const source = path.join(root, 'README.md');
    const target = path.join(root, 'README.copy.md');
    const result = run([source, target]);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(source), result.stderr);
    await assert.rejects(access(target));
  });
});

test('copy-readme --remove deletes the copied README', async () => {
  await withTempFolder(async (root) => {
    const source = path.join(root, 'README.md');
    const target = path.join(root, 'README.copy.md');
    await writeFile(source, '# Title\n');
    assert.equal(run([source, target]).status, 0);
    const result = run(['--remove', source, target]);
    assert.equal(result.status, 0, result.stderr);
    await assert.rejects(access(target));
    assert.equal(await readFile(source, 'utf8'), '# Title\n');
  });
});

test('README page carries the final copy-pass words', async () => {
  const readme = await readFile('docs/reference.md', 'utf8');
  const cases: Array<[number, string]> = [
    [114, "AI Plan Audit stores your Claude Code, Codex and Cursor usage in a local SQLite store. It captures reported quota windows and stores receipts.\n\n- You can build a self-contained local HTML report and import and export records across machines. Reports include tokens, API-equivalent cost, quota rates, drift, reconciliation and the dated price snapshot.\n- Cursor token counts come from its local log and are not billed figures. A Cursor usage export can add billed figures for its own span.\n- You can install or remove the Claude statusline hook. Removal restores the saved settings entry byte for byte.\n\nWith the telemetry choice on, `telemetry status`, `telemetry on` and bare `telemetry` can queue at most one snapshot per UTC calendar day. With telemetry on, queued snapshots are sent at most once per UTC day, after an ordinary command prints its output."],
    [116, "- A scan reads Cursor's and Codex's SQLite databases from copies in `vendor-copies`, inside your data folder. Copies follow the data folder set by `--store` or `AIPLANAUDIT_HOME`. On macOS and Linux, new copy folders use mode 0700, and copies use mode 0600.\n- The scan tries to remove each copy when reading ends, including on Ctrl-C or SIGTERM, but a copy can be left. Failed removals are reported with the copy folder on stderr; `aiplanaudit doctor` counts leftover folders. Cleanup checks for leftovers from killed runs whenever a writable store opens or a database copy starts. It removes only run folders made by the tool and carrying its `.aiplanaudit-run` marker. Other contents stay in place.\n- If a file or symbolic link named `vendor-copies` blocks a required copy, the scan stops without removing it. If the data folder's volume has no room for a required copy, the scan stops and saves nothing."],
    [117, "- On macOS and Linux, the store, `store.db`, is created with mode 0600. SQLite controls the initial permissions of the `-wal`, `-shm` and `-journal` files. On systems other than Windows, opening the store removes group and other permissions from `store.db` and its `-wal`, `-shm` and `-journal` files. Owner permissions stay unchanged."],
    [118, "- Each failed statusline capture writes a `statusline-capture-failures.json.*.event` file in your data folder. When the count reaches 50 or more, that same tick tries to add the events to `statusline-capture-failures.json` and delete them. If the store lock is busy or files cannot be processed, the count can exceed 50. Unreadable events are skipped. `doctor` counts recorded failures and pending events."],
    [119, "- With `AIPLANAUDIT_TELEMETRY=off` set, any telemetry command saves the off choice. With this variable set, any command except `telemetry` or `statusline` also saves the off choice and sends no telemetry. Setting the variable does not clear queued snapshots. After you unset the variable, the choice stays off until you run `aiplanaudit telemetry on`. POSIX: `AIPLANAUDIT_TELEMETRY=off aiplanaudit telemetry status`. PowerShell: `$env:AIPLANAUDIT_TELEMETRY = \"off\"; aiplanaudit telemetry status`."],
    [120, "- With `DO_NOT_TRACK=1` set, any telemetry command saves the off choice, with the same effect as `AIPLANAUDIT_TELEMETRY=off`. POSIX: `DO_NOT_TRACK=1 aiplanaudit telemetry status`. PowerShell: `$env:DO_NOT_TRACK = \"1\"; aiplanaudit telemetry status`."],
    [121, "Run `aiplanaudit telemetry show` to view every document the next send run would post, in send order. Today's snapshot is built in UTC. This command does not queue or send a snapshot. With telemetry on, sending runs at most once per UTC day after an ordinary command's output, posting one snapshot for each UTC day: today's and any kept ones, oldest first. `aiplanaudit telemetry off` saves the off choice, clears queued snapshots and replaces the random install id."],
    [122, "The telemetry payload excludes prompts, code, file and project names, branch names, keys and clock times. Token counts and USD amounts are grouped into ranges. `daysHistoryHeld` is an exact count of days."],
    [123, "- A scan needs database copies when Codex's `logs_2.sqlite` or Cursor's `state.vscdb` is present. If the `vendor-copies` folder cannot be written when a copy is needed, the whole scan fails and saves nothing. If the folder cannot be opened, the scan reports its path and error on stderr and stops with exit code 3. Without either database, a full scan can run without copies. `aiplanaudit scan --vendor claude` needs no database copy."],
  ];
  cases.push([115, "## Install and run\n\nRequires Node 22.15 or later for both installation and building from source.\n\n```text\nnpm install -g aiplanaudit\naiplanaudit --help\n```\n\nWindows: tested in CI, not yet on a real machine.\n\nHistory begins when `aiplanaudit scan` first ingests usage. No scheduler is installed; `aiplanaudit statusline install`, unavailable on native Windows, records the settings path, hashes and prior and installed `statusLine` settings for undo. Each statusline capture keeps only rate-limit percentages and reset times. A gap longer than a vendor's own retention window cannot be recovered.\n\n## Build from source for contributors\n\nRequires pnpm 10.32.1.\n\n```text\npnpm install --frozen-lockfile\npnpm build\nnode packages/cli/bin/aiplanaudit.js --help\n```\n"]);
  cases.push([115, '\nWindows: tested in CI, not yet on a real machine.\n\n']);
  for (const [n, words] of cases) assert.ok(readme.includes(words), `#${n}: ${words.slice(0, 60)}`);
  assert.ok(readme.includes("- `AIPLANAUDIT_TEST_COPY_FAILURE=ENOSPC` makes a copy fail as if the disk were full, for tests."), 'README environment row for the copy-failure test switch');
  const fields = await readFile(path.join('docs', 'telemetry-fields.md'), 'utf8');
  assert.ok(fields.includes("The telemetry payload excludes prompts, code, file and project names, branch names, keys and clock times. Token counts and USD amounts are grouped into ranges. `daysHistoryHeld` is an exact count of days."), '#122 telemetry fields page');
});
