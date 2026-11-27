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

run(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' });
const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-pack-'));
let telemetryServer;
try {
  const pack = run('npm', ['pack', '.', '--pack-destination', root, '--json'], {
    cwd: path.resolve('packages', 'cli'),
    shell: process.platform === 'win32',
  });
  const packed = JSON.parse(pack.stdout);
  const tarballName = packed[0]?.filename;
  if (typeof tarballName !== 'string') throw new Error('npm pack did not return a tarball');
  const tarball = path.join(root, tarballName);
  const fileNames = (packed[0]?.files ?? []).map((file) => file.path);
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
      AIPLANAUDIT_TEST_FEED_BASE_URL: `http://127.0.0.1:${telemetryAddress.port}` },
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
  if (telemetryStatus.schema !== 'aiplanaudit.telemetry-status.v1' || telemetryStatus.effective !== 'off') {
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
  if (telemetryRequests !== 0) throw new Error('packed inert network commands made a request');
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
  if (doctor.priceSnapshot?.id !== 'p-0002' || doctor.feed?.status !== 'disabled') {
    throw new Error('packed doctor did not report price and feed facts');
  }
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
  console.log(`pack smoke: 24 commands passed, version ${manifest.version}, driver ${doctor.store.driver}, records ${claude.recordsAdded}, Codex records ${codex.recordsAdded}, prices rows ${prices.rows.length}, reconcile rows ${reconcile.rows.length}, export rows ${exportRows}, share-safe and full-id HTML report JSON parsed, telemetry status and show, update and version check parsed with ${telemetryRequests} requests, import added ${importAdded}, re-import added ${reimportAdded}, import receipt ${imported.receiptId}, receipt reprinted, quota windows ${quotaWindows}, hook observations ${hookObservations}, settings round trip ${settingsRoundTripEqual}, LICENSE listed, README listed, tarball ${tarballName}`);
} finally {
  if (telemetryServer) await new Promise((resolve) => telemetryServer.close(resolve));
  await rm(root, { recursive: true, force: true });
}
