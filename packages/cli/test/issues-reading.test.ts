// Issue 19 of the numbered list, in what a person or a script reads: the kinds of the events that were kept unread, with
// their counts, from the scan and from doctor.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { withHome, type Home } from './issues-home.js';
import { fill, words } from './issue-words.js';

const KINDS = { 'event_msg/made_up_message': 2, 'made_up_line': 1 };

async function plant(home: Home): Promise<void> {
  const folder = path.join(home.codex, 'sessions', '2026', '11', '14');
  await mkdir(folder, { recursive: true });
  const line = (second: number, type: string, payload: object): string => `${JSON.stringify({ timestamp: `2026-11-14T10:00:0${second}.000Z`, type, payload })}\n`;
  await writeFile(path.join(folder, 'rollout-2026-11-14T10-00-00-made-up.jsonl'), [
    line(0, 'session_meta', { id: 'session-kinds', cwd: '/synthetic/kinds', cli_version: '0.166.0' }), line(1, 'event_msg', { type: 'made_up_message' }),
    line(2, 'made_up_line', {}), line(3, 'event_msg', { type: 'made_up_message' })].join(''));
}

interface Vendor { vendor: string; unknownEvents: number; unknownByKind?: Record<string, number> }

test('IS19: scan --json and doctor --json give each unknown kind with its count', async () => {
  await withHome(async (home) => {
    await plant(home);
    const codex = (vendors: Vendor[] | undefined): Vendor | undefined => vendors?.find((item) => item.vendor === 'codex');
    const scan = codex(home.json<{ vendors: Vendor[] }>(['scan', '--json']).vendors);
    const doctor = codex(home.json<{ vendors: Vendor[] }>(['doctor', '--json']).vendors);
    assert.deepEqual([scan, doctor].map((item) => [item?.unknownEvents, item?.unknownByKind]), [[3, KINDS], [3, KINDS]]);
  });
});

test('IS19: the text of a scan points to doctor once for the vendor with unknown events, and doctor names their kinds and counts', async () => {
  await withHome(async (home) => {
    await plant(home);
    const scan = home.run(['scan']).stdout.split('\n');
    const doctor = home.run(['doctor']).stdout;
    const [before = '', after = ''] = words.unknownKinds.split('{kinds}');
    const line = doctor.split('\n').find((text) => text.includes(before)) ?? '';
    const named = line.slice(line.indexOf(before) + before.length, line.indexOf(after));
    assert.deepEqual({
      pointed: scan.filter((text) => /unknown events kept/.test(text)),
      named: Object.entries(KINDS).filter(([kind, count]) => !new RegExp(`${kind}\\D{1,4}${count}(?!\\d)`).test(named)),
    }, { pointed: [fill(words.scanUnknown, { vendor: 'codex', count: 3 })], named: [] });
  });
});

test('IS19: with no unknown events the scan and doctor say nothing of them', async () => {
  await withHome(async (home) => {
    await home.withStore(() => undefined);
    const texts = [home.run(['scan']), home.run(['doctor'])].map((result) => result.stdout + result.stderr).join('\n');
    assert.doesNotMatch(texts, /unknown events kept|unknown event kinds kept/);
  });
});
