import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? '');
    throw new Error(`${command} exited ${result.status}`);
  }
  return result;
}

// npm pack --json prints a list of packages; from npm 12 it prints an object by package name. Both hold the same fields.
function readPacked(stdout) {
  let printed;
  try { printed = JSON.parse(stdout); } catch { throw new Error('npm pack --json did not print JSON'); }
  const entry = Object.values(printed ?? {})[0];
  if (typeof entry?.filename !== 'string') throw new Error('npm pack did not return a tarball');
  return entry;
}

run(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' });
const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-pack-'));
let telemetryServer;
try {
  const pack = run('npm', ['pack', '.', '--pack-destination', root, '--json'], {
    cwd: path.resolve('packages', 'cli'),
    shell: process.platform === 'win32',
  });
  const packed = readPacked(pack.stdout);
  const tarballName = packed.filename;
  const tarball = path.join(root, tarballName);
  const fileNames = (packed.files ?? []).map((file) => file.path);
  if (!fileNames.includes('LICENSE')) throw new Error('packed tarball did not list LICENSE');
  if (!fileNames.includes('README.md')) throw new Error('packed tarball did not list README.md');
  const prefix = path.join(root, 'prefix');
  run('npm', ['install', '--global', '--prefix', prefix, tarball], {
    shell: process.platform === 'win32',
  });
  const installedPackage = process.platform === 'win32'
    ? path.join(prefix, 'node_modules', 'aiplanaudit')
    : path.join(prefix, 'lib', 'node_modules', 'aiplanaudit');
  const packedReadme = await readFile(path.join(installedPackage, 'README.md'));
  if (!packedReadme.equals(await readFile('README.md'))) throw new Error('packed README.md did not match the root README.md');

  const manifest = JSON.parse(await readFile('packages/cli/package.json', 'utf8'));
  const installedBin = process.platform === 'win32'
    ? path.join(prefix, 'aiplanaudit.cmd')
    : path.join(prefix, 'bin', 'aiplanaudit');
  const claudeHome = path.join(root, 'claude-home');
  const codexHome = path.join(root, 'codex-home');
  await cp(path.resolve('packages', 'engine', 'src', 'readers', 'claude', 'fixtures', '2.1.319', 'home'), claudeHome, { recursive: true });
  await cp(path.resolve('packages', 'engine', 'src', 'readers', 'codex', 'fixtures', '0.152.0', 'home'), codexHome, { recursive: true });
  const auditHome = path.join(root, 'home');
  const settingsFile = path.join(claudeHome, 'settings.json');
  const relativeSettings = path.relative(await realpath(root), await realpath(path.dirname(settingsFile)));
  if (relativeSettings.startsWith('..') || path.isAbsolute(relativeSettings)) throw new Error('pack settings path escaped temporary root');
  const pathValue = process.platform === 'win32' ? `${prefix};${process.env.PATH ?? ''}` : `${path.join(prefix, 'bin')}:${process.env.PATH ?? ''}`;
  let telemetryRequests = 0;
  telemetryServer = createServer((_request, response) => {
    telemetryRequests += 1;
    response.writeHead(204);
    response.end();
  });
  await new Promise((resolve, reject) => {
    telemetryServer.once('error', reject);
    telemetryServer.listen(0, '127.0.0.1', resolve);
  });
  const telemetryAddress = telemetryServer.address();
  if (!telemetryAddress || typeof telemetryAddress === 'string') throw new Error('telemetry loopback server did not bind');
  const commandOptions = {
    encoding: 'utf8',
    env: { ...process.env, HOME: root, USERPROFILE: root, AIPLANAUDIT_HOME: auditHome,
      CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome, PATH: pathValue,
      AIPLANAUDIT_TEST_TELEMETRY_BASE_URL: `http://127.0.0.1:${telemetryAddress.port}`,
      // The update check is switched off here (UC11), so no feed request ever lands on the telemetry counter.
      AIPLANAUDIT_UPDATE_CHECK: 'off' },
    shell: process.platform === 'win32',
  };
  const version = run(installedBin, ['--version'], commandOptions);
  if (version.stdout.trim() !== manifest.version) throw new Error('installed version output did not match');
  const help = run(installedBin, ['--help'], commandOptions);
  if (!help.stdout.includes('Usage:')) throw new Error('installed help output was incomplete');
  const scan = run(installedBin, ['scan', '--json'], commandOptions);
  const scanDocument = JSON.parse(scan.stdout);
  const claude = scanDocument.vendors.find((vendor) => vendor.vendor === 'claude');
  const codex = scanDocument.vendors.find((vendor) => vendor.vendor === 'codex');
  if (claude?.recordsAdded !== 4) throw new Error('packed scan did not ingest fixture totals');
  if (codex?.recordsAdded !== 2) throw new Error('packed Codex scan did not ingest fixture totals');
  const quota = JSON.parse(run(installedBin, ['quota', '--json', '--no-scan'], commandOptions).stdout);
  const quotaWindows = quota.rows.filter((row) => row.kind === 'observation').length;
  if (!quota.rows.some((row) => row.vendor === 'codex' && row.windowLabel === '5h')) throw new Error('packed quota did not report the Codex window');
  const report = run(installedBin, ['report', '--by', 'model', '--json', '--no-scan'], commandOptions);
  const reportDocument = JSON.parse(report.stdout);
  if (reportDocument.schema !== 'aiplanaudit.report.v1') throw new Error('packed report JSON was invalid');
  const prices = JSON.parse(run(installedBin, ['prices', '--json', '--no-scan'], commandOptions).stdout);
  if (prices.schema !== 'aiplanaudit.prices.v1') throw new Error('packed prices JSON was invalid');
  if (!prices.rows.some((row) => row.priced === false && row.model === 'claude-unknown-synthetic')) {
    throw new Error('packed prices did not list the unpriced fixture model');
  }
  const reconcileFixture = path.resolve('packages', 'engine', 'src', 'reconcile', 'fixtures', 'ccusage-20.0.50', 'unknown-claude.json');
  const reconcile = JSON.parse(run(installedBin, ['reconcile', '--ccusage', reconcileFixture, '--json', '--no-scan'], commandOptions).stdout);
  if (reconcile.schema !== 'aiplanaudit.reconcile.v1') throw new Error('packed reconcile JSON was invalid');
  if (!reconcile.rows.some((row) => row.scope === 'model' && row.categories?.unknown)) {
    throw new Error('packed reconcile did not carry categorised model rows');
  }
  const exported = run(installedBin, ['export', '--format', 'ndjson'], commandOptions);
  const exportRows = exported.stdout.trim().split('\n').filter(Boolean).length;
  if (exportRows !== 6) throw new Error('packed export row count did not match records');
  const htmlReportFile = path.join(root, 'report.html');
  await writeFile(htmlReportFile, run(installedBin, ['export', '--format', 'html'], commandOptions).stdout);
  const htmlReport = await readFile(htmlReportFile, 'utf8');
  const embeddedReport = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(htmlReport)?.[1];
  const shareSafeReport = embeddedReport ? JSON.parse(embeddedReport) : undefined;
  if (!shareSafeReport || shareSafeReport.schema !== 'aiplanaudit.report.v1' || shareSafeReport.sessionRows !== undefined) {
    throw new Error('packed HTML export did not contain report JSON');
  }
  const fullHtmlReport = run(installedBin, ['export', '--format', 'html', '--full-session-ids'], commandOptions).stdout;
  const fullEmbeddedReport = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(fullHtmlReport)?.[1];
  const fullReport = fullEmbeddedReport ? JSON.parse(fullEmbeddedReport) : undefined;
  if (!fullReport || fullReport.schema !== 'aiplanaudit.report.v1' || !Array.isArray(fullReport.sessionRows)) {
    throw new Error('packed full-id HTML export did not contain session report JSON');
  }
  if (JSON.stringify(shareSafeReport.rows) !== JSON.stringify(fullReport.rows)) {
    throw new Error('packed HTML export forms did not keep equal totals');
  }
  const telemetryStatus = JSON.parse(run(installedBin, ['telemetry', 'status', '--json'], commandOptions).stdout);
  if (telemetryStatus.schema !== 'aiplanaudit.telemetry-status.v1' || telemetryStatus.effective !== 'on') {
    throw new Error('packed telemetry status was invalid');
  }
  const telemetryPayload = JSON.parse(run(installedBin, ['telemetry', 'show', '--json'], commandOptions).stdout);
  if (telemetryPayload.schema !== 'aiplanaudit.telemetry.v1') throw new Error('packed telemetry show was invalid');
  const update = JSON.parse(run(installedBin, ['update', '--json'], commandOptions).stdout);
  if (update.schema !== 'aiplanaudit.update.v1' || update.feed?.status !== 'disabled') {
    throw new Error('packed update output was invalid');
  }
  const versionCheck = JSON.parse(run(installedBin, ['version', '--check', '--json'], commandOptions).stdout);
  if (versionCheck.schema !== 'aiplanaudit.version.v1' || versionCheck.check?.status !== 'disabled') {
    throw new Error('packed version check output was invalid');
  }
  // scan showed the first-run notice and sent nothing; quota, the second ordinary run, made the day's one send run.
  await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
  if (telemetryRequests !== 1) throw new Error(`packed ordinary commands made ${telemetryRequests} telemetry requests, expected 1`);
  const doNotTrackOptions = { ...commandOptions, env: { ...commandOptions.env, AIPLANAUDIT_HOME: path.join(root, 'home-do-not-track'), DO_NOT_TRACK: '1' } };
  run(installedBin, ['scan', '--json'], doNotTrackOptions);
  run(installedBin, ['quota', '--json', '--no-scan'], doNotTrackOptions);
  await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
  if (telemetryRequests !== 1) throw new Error('packed ordinary commands with DO_NOT_TRACK=1 made a telemetry request');
  const allExport = run(installedBin, ['export', '--all', '--format', 'json'], commandOptions);
  const exportFile = path.join(root, 'all-export.data');
  await writeFile(exportFile, allExport.stdout);
  const importStore = path.join(root, 'import-store');
  const imported = JSON.parse(run(installedBin, ['import', exportFile, '--store', importStore, '--json'], commandOptions).stdout);
  const importAdded = imported.machines.reduce((sum, machine) => sum + machine.added, 0);
  if (importAdded !== 6) throw new Error('packed import did not add every scanned record');
  const reimported = JSON.parse(run(installedBin, ['import', exportFile, '--store', importStore, '--json'], commandOptions).stdout);
  const reimportAdded = reimported.machines.reduce((sum, machine) => sum + machine.added, 0);
  if (reimportAdded !== 0 || reimported.receiptId !== imported.receiptId) throw new Error('packed re-import was not idempotent');
  const receipt = run(installedBin, ['receipt', reportDocument.receiptId, '--json'], commandOptions);
  if (JSON.parse(receipt.stdout).id !== reportDocument.receiptId) throw new Error('packed receipt did not reprint');
  const doctor = JSON.parse(run(installedBin, ['doctor', '--json'], commandOptions).stdout);
  if (!doctor.store?.driver) throw new Error('packed doctor did not report a driver');
  if (doctor.store.integrityCheck !== 'ok' || doctor.store.sizeBytes <= 0) throw new Error('packed doctor did not report healthy store facts');
  if (doctor.feed?.status !== 'disabled') throw new Error('packed doctor did not report feed facts');
  // SC1 and SC5 are collected and thrown together at the end, so neither hides the other or a later check.
  const candidateProblems = [];
  if (doctor.priceSnapshot?.id !== 'p-0004') {
    candidateProblems.push(`SC1: packed doctor names price snapshot ${doctor.priceSnapshot?.id}, expected p-0004`);
  }
  const licenceHolder = (await readFile(path.join(installedPackage, 'LICENSE'), 'utf8')).split(/\r?\n/)[2];
  if (licenceHolder !== 'Copyright (c) 2026 Stravica Works Ltd') {
    candidateProblems.push(`SC5: packed LICENSE line 3 reads "${licenceHolder}"`);
  }
  // IS27: what the npm page shows is read from the packed manifest, and its issues page is that of its own repository.
  const packedManifest = JSON.parse(await readFile(path.join(installedPackage, 'package.json'), 'utf8'));
  const issuesPage = `${packedManifest.repository.url.replace(/^git\+/, '').replace(/\.git$/, '')}/issues`;
  if (packedManifest.bugs?.url !== issuesPage) candidateProblems.push(`IS27: packed bugs.url is ${packedManifest.bugs?.url}, expected ${issuesPage}`);
  if (packedManifest.author !== 'Stravica Works Ltd') candidateProblems.push(`IS27: packed author is ${JSON.stringify(packedManifest.author)}`);
  if (!Array.isArray(doctor.findings)) throw new Error('packed doctor findings were invalid');
  const payload = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 11 }, seven_day: { used_percentage: 22 } } });
  const missingStore = path.join(root, 'missing-record-store');
  const missing = run(installedBin, ['statusline', '--store', missingStore], { ...commandOptions, input: payload });
  if (missing.stdout !== '') throw new Error('packed missing-record hook printed output');
  const counterPrefix = 'statusline-capture-failures.json.';
  const counterEvents = (await readdir(missingStore)).filter((file) => file.startsWith(counterPrefix) && file.endsWith('.event'));
  let missingFailures = 0;
  for (const event of counterEvents) {
    if (JSON.parse(await readFile(path.join(missingStore, event), 'utf8')).kind === 'missingInstallRecord') missingFailures += 1;
  }
  if (missingFailures !== 1) throw new Error('packed missing-record hook did not count its skip');
  let hookObservations = 0;
  let settingsRoundTripEqual = false;
  if (process.platform === 'win32') {
    const refused = spawnSync(installedBin, ['statusline', 'install', '--yes', '--json'], commandOptions);
    if (refused.status !== 2 || JSON.parse(refused.stdout).findings?.[0]?.kind !== 'nativeWindows') throw new Error('packed Windows install did not refuse');
  } else {
    const before = '{}\n';
    await writeFile(settingsFile, before);
    const beforeHash = createHash('sha256').update(before).digest('hex');
    run(installedBin, ['statusline', 'install', '--yes'], commandOptions);
    const captured = run(installedBin, ['statusline'], { ...commandOptions, input: payload });
    if (captured.stdout !== '') throw new Error('packed hook without a chained command printed output');
    const afterQuota = JSON.parse(run(installedBin, ['quota', '--json', '--no-scan', '--vendor', 'claude'], commandOptions).stdout);
    hookObservations = afterQuota.rows.filter((row) => row.kind === 'observation').length;
    if (hookObservations !== 2) throw new Error('packed hook did not store two observations');
    run(installedBin, ['statusline', 'remove'], commandOptions);
    const restored = await readFile(settingsFile, 'utf8');
    settingsRoundTripEqual = createHash('sha256').update(restored).digest('hex') === beforeHash;
    if (!settingsRoundTripEqual) throw new Error('packed settings round trip changed bytes');
  }
  // UC9-refuse: no packed text file (no NUL byte), read from the installed copy, still says update
  // checks are off. The sentences are the words file's text today of every changed and split entry, carried by script
  // from the approved words file as packages/cli/test/update-check-words.test.ts carries them in its `stale` list.
  const staleUpdateCheck = [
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
  const staleFound = [];
  for (const name of fileNames) {
    const bytes = await readFile(path.join(installedPackage, name));
    if (bytes.includes(0)) continue;
    const text = bytes.toString('utf8');
    for (const sentence of staleUpdateCheck) if (text.includes(sentence)) staleFound.push(`${name}: ${sentence.slice(0, 60)}`);
  }
  if (staleFound.length > 0) {
    process.stderr.write(`${staleFound.join('\n')}\n`);
    throw new Error(`packed file still says update checks are off: ${staleFound[0]} (${staleFound.length} found)`);
  }
  // H2: no source map is packed. Only the collected SC1 and SC5 problems are thrown after this check.
  const packedMaps = fileNames.filter((name) => name.endsWith('.map'));
  if (packedMaps.length > 0) throw new Error(`packed tarball lists a source map: ${packedMaps.join(', ')}`);
  if (candidateProblems.length > 0) throw new Error(candidateProblems.join('\n'));
  console.log(`pack smoke: 24 commands passed, version ${manifest.version}, driver ${doctor.store.driver}, records ${claude.recordsAdded}, Codex records ${codex.recordsAdded}, prices rows ${prices.rows.length}, reconcile rows ${reconcile.rows.length}, export rows ${exportRows}, share-safe and full-id HTML report JSON parsed, telemetry status and show, update and version check parsed with ${telemetryRequests} requests, import added ${importAdded}, re-import added ${reimportAdded}, import receipt ${imported.receiptId}, receipt reprinted, quota windows ${quotaWindows}, hook observations ${hookObservations}, settings round trip ${settingsRoundTripEqual}, LICENSE listed, README listed, tarball ${tarballName}`);
} finally {
  if (telemetryServer) await new Promise((resolve) => telemetryServer.close(resolve));
  await rm(root, { recursive: true, force: true });
}
