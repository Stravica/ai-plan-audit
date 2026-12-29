// Hygiene for a response whose running total was stored before its file moved: what the counts say, whose rows stay, and
// what a re-parse of the stored lines leaves.
import assert from 'node:assert/strict';
import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { hashValue, type Store } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { reparseRawEvents } from '../../update/index.js';
import { figures, growSession, openMachineStore, responseId, sessionFile, sessionMeta, tokenCount, totalId, turnContext, usageRecord, writeSession,
  type LoggedLine } from './fixtures/growth.js';
import { scanCodex } from './read.js';

const session = 'session-moved';
const cwd = '/synthetic/project-moved';
const one = figures(1000, 100, 0, 100, 0);
const two = figures(1000, 200, 0, 100, 0);
const both = figures(2000, 300, 0, 200, 0);
const lines: LoggedLine[] = [sessionMeta(0, { session, cwd, version: '0.166.0' }), turnContext(1, 'gpt-5', cwd),
  tokenCount(2, { total: one, last: one }), tokenCount(3, { total: both, last: two }), usageRecord(4, 'response-2', two, session)];
const counted = [responseId('response-2'), totalId(session, one)].sort();
const ids = (store: Store): string[] => store.recordIds();

async function withHome(run: (home: { file: string; dayFolder: (day: string) => string; archived: string; store: Store; scan: () => ReturnType<typeof scanCodex> }) => Promise<void>): Promise<void> {
  await withTempFolder(async (root) => {
    const codexHome = path.join(root, 'codex');
    const store = await openMachineStore(path.join(root, 'store'));
    try {
      await run({ file: sessionFile(codexHome, 'moved'), archived: path.join(codexHome, 'archived_sessions', 'rollout-moved.jsonl'), store,
        dayFolder: (day) => path.join(codexHome, 'sessions', '2025', '01', day, 'rollout-moved.jsonl'),
        scan: () => scanCodex(store, { HOME: root, CODEX_HOME: codexHome }) });
    } finally { await store.close(); }
  });
}
async function move(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  await rename(from, to);
}

test('a total that an earlier scan stored is not taken off the count of rows this scan added', async () => {
  await withHome(async ({ file, archived, store, scan }) => {
    await writeSession(file, lines.slice(0, 4));
    assert.equal((await scan()).recordsAdded, 2);
    await growSession(file, lines.slice(4));
    await move(file, archived);
    const summary = await scan();
    assert.deepEqual([summary.recordsAdded, summary.recordsUpdated], [1, 0]);
    assert.deepEqual(ids(store), counted);
  });
});

test('a total that the same scan added from another copy of the file is taken off its count', async () => {
  await withHome(async ({ file, archived, store, scan }) => {
    await writeSession(archived, lines.slice(0, 4));
    await writeSession(file, lines);
    assert.equal((await scan()).recordsAdded, 2);
    assert.deepEqual(ids(store), counted);
  });
});

test("another machine's row with the total's id stays", async () => {
  await withHome(async ({ file, archived, store, scan }) => {
    await writeSession(file, lines.slice(0, 4));
    await scan();
    store.database.run("UPDATE records SET machineId = 'machine-other'");
    const before = store.records();
    await growSession(file, lines.slice(4));
    await move(file, archived);
    await scan();
    assert.deepEqual(store.records().filter((row) => row.machineId === 'machine-other'), before);
  });
});

test('a file scanned whole after its move, that then grows, loses the total stored under its old name', async () => {
  await withHome(async ({ file, archived, store, scan }) => {
    await writeSession(file, lines.slice(0, 4));
    await scan();
    await move(file, archived);
    await scan();
    await growSession(archived, lines.slice(4));
    assert.equal((await scan()).recordsAdded, 1);
    assert.deepEqual(ids(store), counted);
    assert.deepEqual(store.rawEvents().filter((event) => event.becameRecord).map((event) => event.eventKind).sort(),
      ['event_msg/token_count', 'event_msg/token_count', 'token_usage_record']);
  });
});

for (const oldNameFirst of [true, false]) {
  test(`a re-parse by a later reader leaves the total out, the ${oldNameFirst ? 'old' : 'new'} name read first`, async () => {
    await withHome(async ({ dayFolder, store, scan }) => {
      // A re-parse reads the files in the order of their hashed paths.
      const [low, high] = [dayFolder('01'), dayFolder('02')].sort((left, right) => hashValue(left) < hashValue(right) ? -1 : 1);
      const [file, moved] = oldNameFirst ? [low!, high!] : [high!, low!];
      assert.ok(moved);
      await writeSession(file, lines.slice(0, 4));
      await scan();
      await growSession(file, lines.slice(4));
      await move(file, moved);
      await scan();
      const before = store.records();
      const result = await reparseRawEvents(store, { claude: 'claude-2', codex: 'codex-3', cursor: 'cursor-1' });
      assert.deepEqual([result.recordsAdded, result.recordsUpdated, result.eventsConverted], [0, 0, 0]);
      assert.equal(result.remaining, result.attempted);
      assert.deepEqual(store.records(), before);
      assert.deepEqual(ids(store), counted);
    });
  });
}
