import assert from 'node:assert/strict';
import { appendFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { openStore } from '../../engine/src/store/index.js';
import { prepareCursorFixture } from './cursor-fixture.js';
import { spawnEnv } from './spawn-env.js';

const bin = path.resolve('packages', 'cli', 'bin', 'aiplanaudit.js');
function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: spawnEnv(env) });
}

test('doctor and sources describe the Cursor fixture source and diagnostic boundaries', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const fixture = await prepareCursorFixture(root);
    const { cursorHome } = fixture;
    const env = {
      ...fixture.env,
      TZ: 'Europe/London',
    };
    const privateVersions = ['someone@example.invalid', '/synthetic/private/folder'];
    const log = path.join(cursorHome, 'logs', '20261110T091500', 'window1_wb0', 'exthost',
      'anysphere.cursor-always-local', 'synthetic-a.log');
    const privateLines = privateVersions.map((clientVersion, index) =>
      `2026-11-10 09:${30 + index}:00.000 [info] ${JSON.stringify({ metadata: {
        inputTokens: '10', outputTokens: '2', cacheReadTokens: '1', cacheWriteTokens: '0',
        client_version: clientVersion,
      } })}`);
    await appendFile(log, `\n${privateLines.join('\n')}\n`);

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(scan.status, 0, scan.stderr);
    const storeBytes = Buffer.concat(await Promise.all((await readdir(storeFolder))
      .filter((file) => file === 'store.db' || file === 'store.db-wal' || file === 'store.db-shm')
      .map((file) => readFile(path.join(storeFolder, file))))).toString('utf8');
    for (const sentinel of privateVersions) assert.equal(storeBytes.includes(sentinel), false, sentinel);

    const doctor = runCli(['doctor', '--store', storeFolder, '--json'], env);
    assert.equal(doctor.status, 0, doctor.stderr);
    const doctorCursor = (JSON.parse(doctor.stdout) as { vendors: Array<Record<string, unknown>> }).vendors
      .find((vendor) => vendor.vendor === 'cursor');
    assert.ok(doctorCursor);
    assert.equal(doctorCursor.readerVersion, 'cursor-1');
    assert.deepEqual(doctorCursor.versions, ['3.30.14', 'unknown']);
    assert.equal(doctorCursor.unknownEvents, 2);
    assert.equal(doctorCursor.unparsedLines, 0);
    assert.equal(doctorCursor.failedCopies, 0);
    assert.equal(doctorCursor.ambiguousTimes, 1);
    assert.equal(doctorCursor.conversationsWithoutTokens, 2);
    assert.equal(doctorCursor.joinRate, 5 / 7);
    assert.equal(doctorCursor.unknownExtraHeaders, 0);
    assert.equal(doctorCursor.nonBlankOptionalCells, 0);
    assert.ok((doctorCursor.paths as Array<{ path: string; status: string }>).some((row) =>
      row.path === cursorHome && row.status === 'found'));
    const doctorText = runCli(['doctor', '--store', storeFolder], env);
    assert.equal(doctorText.status, 0, doctorText.stderr);
    assert.match(doctorText.stdout,
      /cursor: reader cursor-1; 1 path found; versions 3\.30\.14, unknown; 2 unknown; 0 unparsed; join rate 5\/7;.*1 ambiguous time;/);

    const sources = runCli(['sources', '--store', storeFolder, '--json'], env);
    assert.equal(sources.status, 0, sources.stderr);
    const sourcesDocument = JSON.parse(sources.stdout) as {
      locations: Array<{ vendor: string; path: string; status: string }>;
      vendorVersions: Array<{ vendor: string; detected: string[]; readerVersion: string | null; status: string }>;
      namedFiles: string[];
      copiedNotSaved: string[];
      cursorDatabaseCopy: string;
      codexDatabaseCopy: string;
      readNotKept: string[];
      neverRead: string[];
    };
    assert.ok(sourcesDocument.locations.some((row) =>
      row.vendor === 'cursor' && row.path === cursorHome && row.status === 'found'));
    assert.deepEqual(sourcesDocument.vendorVersions.find((vendor) => vendor.vendor === 'cursor'), {
      vendor: 'cursor',
      detected: ['3.30.14', 'unknown'],
      readerVersion: 'cursor-1',
      status: 'available',
      coverage: [
        'Cursor data held from 2026-10-25 on this machine',
        'Cursor token counts come from its local log and are not billed figures',
      ],
    });
    const copiedItems = [
      'Cursor message text',
      'Cursor auth keys (cursorAuth/*)',
      'Cursor account email',
    ];
    assert.deepEqual(sourcesDocument.copiedNotSaved, copiedItems);
    const databaseCopy = "The whole Cursor state.vscdb is copied on this machine before queries run. The copy goes in the data folder's vendor-copies sub-folder. The tool tries to remove the copy and reports any failure with its folder on stderr. Later runs that make a copy or open the store for writing try to remove leftover folders made by the tool, excluding those with other files or a process that appears to be running. Leftover folders can outlast the next scan; stderr and doctor count them and name any run folders that cannot be opened. If vendor-copies cannot be opened or listed, stderr and doctor report its path and error code instead of a count.";
    assert.equal(sourcesDocument.cursorDatabaseCopy, databaseCopy);
    const codexDatabaseCopy = "Where logs_2.sqlite exists, each Codex scan copies it whole with any -wal and -shm files. The copy goes in the data folder's vendor-copies sub-folder. The query returns only thread_id and service_tier from logs rows to fill in service tiers on usage records. The tool tries to remove the copy and reports any failure with its folder on stderr. Later runs that make a copy or open the store for writing try to remove leftover folders made by the tool, excluding those with other files or a process that appears to be running. Leftover folders can outlast the next scan; stderr and doctor count them and name any run folders that cannot be opened. If vendor-copies cannot be opened or listed, stderr and doctor report its path and error code instead of a count.";
    assert.equal(sourcesDocument.codexDatabaseCopy, codexDatabaseCopy);
    const readNotKeptItems = [
      'Claude Code prompt and reply text: transcript lines are parsed whole; only usage fields and related metadata are kept.',
      'Codex prompt and reply text: rollout lines are parsed whole; only usage fields and related metadata are kept.',
      'Cursor message text: queries parse whole composerData and user-turn rows, returning only conversation ids, times, model names and context token counts.',
    ];
    assert.deepEqual(sourcesDocument.readNotKept, readNotKeptItems);
    assert.equal(sourcesDocument.neverRead.some((item) => item.startsWith('Cursor')), false);
    const usageFileItems = [
      "cursor import reads each row's User cell from the usage CSV you name. It rejects files with more than one user. It keeps nothing from User cells",
      'cursor import reads every PR Author, Repo, PR Number, Cloud Agent ID and Automation ID cell from the usage CSV you name. It keeps one total count of non-blank cells across these five optional columns. Their values are kept only in each stored row hash to prevent duplicates on re-import',
    ];
    assert.deepEqual(sourcesDocument.namedFiles.slice(-2), usageFileItems);
    const namedItems = ['reconcile --ccusage reads the named ccusage daily JSON file and scans vendor files first unless --no-scan is passed', 'update-check.json records the check time and any newer version on your machine only, unless checks are off', ...usageFileItems];
    assert.deepEqual(sourcesDocument.namedFiles, namedItems);
    assert.equal(sourcesDocument.neverRead.some((item) => item.startsWith('Cursor usage file')), false);
    const sourcesText = runCli(['sources', '--store', storeFolder], env);
    assert.equal(sourcesText.status, 0, sourcesText.stderr);
    assert.match(sourcesText.stdout, /cursor: available, versions 3\.30\.14, unknown/);
    for (const sentinel of privateVersions) {
      assert.equal(doctor.stdout.includes(sentinel), false, sentinel);
      assert.equal(doctorText.stdout.includes(sentinel), false, sentinel);
      assert.equal(sources.stdout.includes(sentinel), false, sentinel);
      assert.equal(sourcesText.stdout.includes(sentinel), false, sentinel);
    }
    const textLine = (heading: string) => sourcesText.stdout.split('\n').find((line) => line.startsWith(`${heading}: `)) ?? '';
    const namedBlock = `\nNamed files:\n${namedItems.map((item) => `  ${item}`).join('\n')}\nStatusline settings: `;
    assert.ok(sourcesText.stdout.includes(namedBlock), namedBlock);
    const copiedBlock = `\nCopied fields (never saved to store.db):\n${copiedItems.map((item) => `  ${item}`).join('\n')}\nCursor database copy: ${databaseCopy}\nCodex database copy: ${codexDatabaseCopy}\nMessage text read but not kept:\n${readNotKeptItems.map((item) => `  ${item}`).join('\n')}\nNever read: `;
    assert.ok(sourcesText.stdout.includes(copiedBlock), copiedBlock);
    assert.equal(textLine('Never read').includes('Cursor'), false, textLine('Never read'));
  });
});

test('doctor and sources sanitize legacy stored Cursor client versions and scan rewrites them', async () => {
  await withTempFolder(async (root) => {
    const storeFolder = path.join(root, 'store');
    const fixture = await prepareCursorFixture(root);
    const env = { ...fixture.env, TZ: 'Europe/London' };
    const unsafePath = '/synthetic/private/folder';
    const unsafeEmail = 'someone@example.invalid';
    const sourceFile = 'synthetic-legacy-cursor-source';
    const sourceOffset = 37;
    const lineHash = 'a'.repeat(64);

    const initialScan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(initialScan.status, 0, initialScan.stderr);
    const seeded = await openStore({ storeOverride: storeFolder });
    try {
      seeded.insertRawEvent({
        vendor: 'cursor', sourceFile, sourceOffset, sniffedVersion: unsafePath,
        readerVersion: 'cursor-1', eventKind: 'cursor-token-line', becameRecord: false,
        envelope: JSON.stringify({
          prefix: '2026-11-10 09:33:00.000 [info] ',
          metadata: {
            inputTokens: '10', outputTokens: '2', cacheReadTokens: '1', cacheWriteTokens: '0',
            client_version: unsafePath,
          },
          relativeFileHash: 'b'.repeat(64),
          lineHash,
        }),
      });
      seeded.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('cursorDiagnosticSummary', ?)",
        [JSON.stringify({ versions: ['3.30.14', unsafeEmail], ambiguousTimes: 1 })]);
    } finally {
      await seeded.close();
    }

    const commands = [
      ['doctor', '--store', storeFolder],
      ['doctor', '--store', storeFolder, '--json'],
      ['sources', '--store', storeFolder],
      ['sources', '--store', storeFolder, '--json'],
    ];
    for (const args of commands) {
      const result = runCli(args, env);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes('3.30.14'), args.join(' '));
      for (const marker of [unsafePath, unsafeEmail]) {
        assert.equal(result.stdout.includes(marker), false, `${args.join(' ')} exposed ${marker}`);
      }
    }

    const scan = runCli(['scan', '--vendor', 'cursor', '--store', storeFolder, '--json'], env);
    assert.equal(scan.status, 0, scan.stderr);
    const checked = await openStore({ storeOverride: storeFolder, readonly: true });
    try {
      const legacy = checked.rawEvents().find((event) =>
        event.vendor === 'cursor' && event.sourceFile === sourceFile && event.sourceOffset === sourceOffset);
      assert.ok(legacy);
      assert.equal(legacy.sniffedVersion, 'unknown');
      const envelope = JSON.parse(legacy.envelope) as {
        metadata?: { client_version?: string };
        lineHash?: string;
      };
      assert.equal(envelope.metadata?.client_version, 'unknown');
      assert.equal(envelope.lineHash, lineHash);
      const diagnostic = checked.database.get<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'cursorDiagnosticSummary'",
      );
      assert.deepEqual(JSON.parse(diagnostic?.value ?? '').versions, ['3.30.14']);
    } finally {
      await checked.close();
    }
    const storeBytes = Buffer.concat(await Promise.all((await readdir(storeFolder))
      .filter((file) => file === 'store.db' || file === 'store.db-wal' || file === 'store.db-shm')
      .map((file) => readFile(path.join(storeFolder, file))))).toString('utf8');
    for (const marker of [unsafePath, unsafeEmail]) assert.equal(storeBytes.includes(marker), false, marker);
  });
});
