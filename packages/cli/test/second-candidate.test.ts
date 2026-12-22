// The second candidate's criteria that had no test file of their own: SC1 (prices through the CLI), SC2 (the README
// section), SC3 (the notice in a fresh home), SC5 (the licence files) and SC6 (the help pointer).
// Read from what a user receives: what the CLI prints through its entry point, the README, the reference page and the
// licence files. Each approved string is carried by script from the second candidate's words file; none is written here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { priceSnapshot } from '../../engine/src/prices/index.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { verbRegistry } from '../src/registry.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');

// A run of the CLI in a home that holds no usage; every folder it reads or writes is under root.
function run(args: string[], root: string): { status: number | null; stdout: string; stderr: string } {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'local-appdata'), XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_DATA_HOME: path.join(root, 'xdg-data'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-empty'), CODEX_HOME: path.join(root, 'codex-empty'), AIPLANAUDIT_HOME: path.join(root, 'store') };
  delete environment.DO_NOT_TRACK;
  delete environment.AIPLANAUDIT_TELEMETRY;
  delete environment.AIPLANAUDIT_UPDATE_CHECK;
  const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(environment) });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const readLines = async (file: string): Promise<string[]> => (await readFile(file, 'utf8')).split(/\r?\n/);

// CW-01 and CW-02, the README's telemetry heading and paragraph.
const TELEMETRY_HEADING = "### Telemetry";
const TELEMETRY_PARAGRAPH = "Telemetry is on by default and starts sending on a later run, after you have seen the first-run notice. Telemetry has at most one send run per UTC day, posting one aggregate snapshot for each UTC day: today's and any kept ones, oldest first. To stop telemetry, run `aiplanaudit telemetry off`, or set `AIPLANAUDIT_TELEMETRY=off` or `DO_NOT_TRACK=1`. `aiplanaudit telemetry show` prints exactly what the next send run would post, without sending it.";
// The approved telemetry sentence the paragraph carries.
const TELEMETRY_SENTENCE = "Telemetry has at most one send run per UTC day, posting one aggregate snapshot for each UTC day: today's and any kept ones, oldest first.";
// The network cell: the icon line as it was with CW-04 as its alt text, CW-03 as its heading, and the cell's text line
// as it was less the telemetry sentence.
const NETWORK_CELL = [
  "<picture><source media=\"(prefers-color-scheme: dark)\" srcset=\"https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-network-dark.svg\"><img src=\"https://raw.githubusercontent.com/Stravica/ai-plan-audit/HEAD/docs/assets/readme/icon-network-light.svg\" width=\"40\" height=\"40\" alt=\"Network requests\"></picture><br>",
  "<strong>Price and update checks</strong><br>",
  "The <code>prices --check</code> command makes network requests when you run it. After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set <code>AIPLANAUDIT_UPDATE_CHECK=off</code> or <code>DO_NOT_TRACK=1</code>.",
];
// CW-05, the notice's update-check line.
const UPDATE_CHECK_NOTICE = "Update checks are on by default, but this first run makes no update request. On later runs, automatic checks request one release file after ordinary command output, at most once every 24 hours. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`.";
const LICENCE_HOLDER = "Copyright (c) 2026 Stravica Works Ltd";

test('SC1: prices --json names the p-0003 snapshot and carries its own date', async () => {
  await withTempFolder(async (root) => {
    const result = run(['prices', '--json', '--no-scan'], root);
    assert.equal(result.status, 0, result.stderr);
    const document = JSON.parse(result.stdout) as { snapshotId: string; snapshotDate: string };
    assert.equal(document.snapshotDate, priceSnapshot.retrievedAt);
    assert.equal(new Date(`${document.snapshotDate}T00:00:00.000Z`).toISOString().slice(0, 10), document.snapshotDate);
    assert.equal(document.snapshotId, 'p-0003');
  });
});

// The README lines between the section's heading and the Docs heading.
async function networkSection(): Promise<string[]> {
  const lines = await readLines('README.md');
  const start = lines.indexOf('## What it reads, keeps and sends');
  const end = lines.indexOf('## Docs');
  assert.ok(start >= 0 && end > start, 'the README section or the Docs heading after it is missing');
  return lines.slice(start + 1, end);
}

test('SC2: the README gives telemetry its own heading and paragraph after the table (CW-01, CW-02)', async () => {
  const section = await networkSection();
  const tableEnd = section.lastIndexOf('</table>');
  assert.ok(tableEnd >= 0, 'the section has no table');
  const after = section.slice(tableEnd + 1).filter((line) => line.trim() !== '');
  const heading = after.indexOf(TELEMETRY_HEADING);
  assert.ok(heading >= 0, `no "${TELEMETRY_HEADING}" after the table`);
  assert.equal(after[heading + 1], TELEMETRY_PARAGRAPH);
});

test('SC2: the README network cell carries its new icon text and heading and no telemetry sentence (CW-03, CW-04)', async () => {
  const section = await networkSection();
  const icon = section.findIndex((line) => line.includes('icon-network-light.svg'));
  assert.ok(icon >= 0, 'the section has no network icon');
  const cell = section.slice(icon, section.indexOf('</td>', icon)).filter((line) => line.trim() !== '');
  assert.deepEqual(cell, NETWORK_CELL);
});

test('SC2: the approved telemetry sentence is in the README whole, once', async () => {
  assert.equal((await readFile('README.md', 'utf8')).split(TELEMETRY_SENTENCE).length - 1, 1);
});

test('SC3: the first run in a fresh home prints the update-check notice once, and the second run does not (CW-05)', async () => {
  await withTempFolder(async (root) => {
    const shown: number[] = [];
    for (let index = 0; index < 2; index += 1) {
      const result = run(['scan', '--json'], root);
      assert.equal(result.status, 0, result.stderr);
      shown.push(result.stderr.split(/\r?\n/).filter((line) => line === UPDATE_CHECK_NOTICE).length);
    }
    assert.deepEqual(shown, [1, 0]);
  });
});

test('SC5: both licence files name Stravica Works Ltd on line 3', async () => {
  const files = ['LICENSE', path.join('packages', 'cli', 'LICENSE')];
  assert.deepEqual(await Promise.all(files.map(async (file) => (await readLines(file))[2])), files.map(() => LICENCE_HOLDER));
});

const anchorOf = (verb: string): string => verb.replaceAll(' ', '-');

test('SC6: help for every verb points at its heading in the reference page', async () => {
  await withTempFolder((root) => {
    const store = path.join(root, 'pointer-store');
    const printed: string[] = [];
    const wanted: string[] = [];
    for (const verb of verbRegistry) {
      const pointer = `Source of truth: the store at ${path.resolve(store)}; https://github.com/Stravica/ai-plan-audit/blob/HEAD/docs/reference.md#${anchorOf(verb.name)}`;
      // The pointer ends --help; the manual prints notes and examples after it.
      const help = run([...verb.command, '--help', '--store', store], root);
      assert.equal(help.status, 0, `${verb.name}: ${help.stderr}`);
      const manual = run(['help', ...verb.command, '--store', store], root);
      assert.equal(manual.status, 0, `help ${verb.name}: ${manual.stderr}`);
      const pointerOf = (text: string): string | undefined => text.split(/\r?\n/).find((line) => line.startsWith('Source of truth:'));
      printed.push(`${verb.name}: ${help.stdout.trimEnd().split(/\r?\n/).at(-1)}`, `help ${verb.name}: ${pointerOf(manual.stdout)}`);
      wanted.push(`${verb.name}: ${pointer}`, `help ${verb.name}: ${pointer}`);
    }
    assert.deepEqual(printed, wanted);
    return Promise.resolve();
  });
});

test('SC6: the reference page has a heading that makes each verb anchor', async () => {
  // GitHub's anchor: lower case, punctuation dropped, spaces to hyphens. A repeated one gets a number, so the first counts.
  const headings = (await readLines('docs/reference.md')).filter((line) => /^#{1,6} /.test(line));
  const slug = (heading: string): string => heading.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-');
  for (const verb of verbRegistry) {
    assert.equal(headings.find((heading) => slug(heading) === anchorOf(verb.name)), `### ${verb.name}`, verb.name);
  }
});
