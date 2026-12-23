// Issues 32 and 54 of the numbered list: what the tool says of its own switches, on standard error. The telemetry cases
// run without DO_NOT_TRACK, against a loopback server that this file starts and counts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { noticeLines } from '../src/notice.js';
import { bin, environmentOf, withHome, type Home, type Ran } from './issues-home.js';
import { words } from './issue-words.js';
import { spawnEnv, TELEMETRY_OVERRIDE_VARIABLE } from './spawn-env.js';

async function withSink(work: (url: string, requests: () => number) => Promise<void>): Promise<void> {
  let requests = 0;
  const server = createServer((request, response) => { requests += 1; request.resume(); request.on('end', () => response.writeHead(202).end()); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => requests); } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}

// Without blocking this process, so that its server answers while the child runs.
function run(home: Home, args: string[], environment: NodeJS.ProcessEnv): Promise<Ran> {
  const child = spawn(process.execPath, [bin, ...args], { env: spawnEnv(environmentOf(home.root, { DO_NOT_TRACK: undefined, ...environment })), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end('{}');
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (text: string) => { out.stdout += text; });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { out.stderr += text; });
  return new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (status) => resolve({ status, ...out })); });
}
const times = (text: string, line: string): number => text.split('\n').filter((item) => item === line).length;

test('IS32: a value of AIPLANAUDIT_TELEMETRY that is not known stops sending and says so on every run, and a JSON document stays whole', async () => {
  await withHome((home) => withSink(async (url, requests) => {
    const environment = { [TELEMETRY_OVERRIDE_VARIABLE]: url };
    await run(home, ['scan'], environment);
    const got = [];
    for (const value of ['offf', 'OFFF', 'disabled']) {
      const result = await run(home, ['report', '--json', '--no-scan'], { ...environment, AIPLANAUDIT_TELEMETRY: value });
      got.push([value, times(result.stderr, words.telemetryValue), (JSON.parse(result.stdout) as { schema: string }).schema]);
    }
    const { choice } = await savedChoice(home, environment);
    assert.deepEqual([got, requests(), choice], [['offf', 'OFFF', 'disabled'].map((value) => [value, 1, 'aiplanaudit.report.v1']), 0, false]);
  }));
});

// What telemetry status says of the saved choice, once the variable is gone.
async function savedChoice(home: Home, environment: NodeJS.ProcessEnv): Promise<{ choice: unknown }> {
  const status = JSON.parse((await run(home, ['telemetry', 'status', '--json'], environment)).stdout) as Record<string, unknown>;
  return { choice: status.choice === 'off' || status.enabled === false || status.effective === 'off' || status.effective === false ? false : status };
}

test('IS32: the known words, in any case of letters, print nothing, and the words for off send nothing', async () => {
  const got: Record<string, unknown> = {}; const wanted: Record<string, unknown> = {};
  for (const value of ['off', 'OFF', '0', 'False', 'no', '', 'on', '1', 'True', 'YES']) {
    await withHome((home) => withSink(async (url, requests) => {
      const environment = { [TELEMETRY_OVERRIDE_VARIABLE]: url, AIPLANAUDIT_TELEMETRY: value };
      await run(home, ['scan'], environment);
      const { stderr } = await run(home, ['sources'], environment);
      got[value] = [/AIPLANAUDIT_TELEMETRY/.test(stderr), requests()];
      wanted[value] = [false, ['off', '0', 'false', 'no'].includes(value.toLowerCase()) ? 0 : 1];
    }));
  }
  assert.deepEqual(got, wanted);
});

test('IS32: DO_NOT_TRACK stops sending before the value is looked at, and the status line hook never says it', async () => {
  await withHome((home) => withSink(async (url, requests) => {
    const environment = { [TELEMETRY_OVERRIDE_VARIABLE]: url };
    await run(home, ['scan'], environment);
    const hook = await run(home, ['statusline'], { ...environment, AIPLANAUDIT_TELEMETRY: 'offf' });
    const track = await run(home, ['sources'], { ...environment, AIPLANAUDIT_TELEMETRY: 'offf', DO_NOT_TRACK: '1' });
    assert.deepEqual([hook.stdout + hook.stderr, /Unrecognised/.test(track.stderr), requests()], ['', false, 0]);
  }));
});

// ---------------------------------------------------------------------------------------------------------------- IS54

test('IS54: a first run with a switch set says after the notice what the switch does, once', async () => {
  const { noticeTelemetryOff: telemetry, noticeUpdateOff: update, noticeBothOff: both } = words;
  const cases: Array<[string, NodeJS.ProcessEnv, string | undefined]> = [
    ['telemetry off', { AIPLANAUDIT_TELEMETRY: 'off', AIPLANAUDIT_UPDATE_CHECK: '' }, telemetry], ['update checks off', { AIPLANAUDIT_UPDATE_CHECK: 'off' }, update],
    ['both off', { AIPLANAUDIT_TELEMETRY: 'off', AIPLANAUDIT_UPDATE_CHECK: 'off' }, both], ['DO_NOT_TRACK', { DO_NOT_TRACK: '1', AIPLANAUDIT_UPDATE_CHECK: '' }, both],
    ['no switch', { AIPLANAUDIT_UPDATE_CHECK: '' }, undefined], ['switches set to on', { AIPLANAUDIT_TELEMETRY: 'on', AIPLANAUDIT_UPDATE_CHECK: 'on', DO_NOT_TRACK: '0' }, undefined],
  ];
  const got: unknown[] = []; const wanted: unknown[] = [];
  for (const [name, environment, line] of cases) {
    await withHome((home) => withSink(async (url) => {
      const first = await run(home, ['scan', '--json'], { [TELEMETRY_OVERRIDE_VARIABLE]: url, ...environment });
      const notice = noticeLines(home.store);
      const lines = first.stderr.trimEnd().split('\n');
      assert.deepEqual(lines.slice(0, notice.length), notice);
      // Later runs with a request to make would need a feed, so only those with the checks off are run again.
      const later = environment.AIPLANAUDIT_UPDATE_CHECK === 'off' || environment.DO_NOT_TRACK === '1' ? (await run(home, ['scan', '--json'], { [TELEMETRY_OVERRIDE_VARIABLE]: url, ...environment })).stderr : '';
      got.push([name, lines.slice(notice.length), later]); wanted.push([name, line ? [line] : [], '']);
    }));
  }
  assert.deepEqual(got, wanted);
});
