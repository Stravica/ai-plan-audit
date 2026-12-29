import { coverageLine, type ReportOptions } from '../../engine/src/report.js';
import { renderRootHelp, renderVerbHelp } from './help.js';
import { isOrdinaryTelemetryCommand, parseArgv, type ParsedCommand, UsageError } from './parser.js';
import { doctorMeetsFailOn, doctorResult, formatDoctor } from './verbs/doctor.js';
import { formatReportCsv, formatReportNdjson, formatReportTable, reportResult } from './verbs/report.js';
import { executeScan, scanLines } from './verbs/scan.js';
import { formatSources, sourcesResult } from './verbs/sources.js';
import { formatVersion, packageVersion, versionResult } from './verbs/version.js';
import { streamExportResult, streamHtmlExportResult } from './verbs/export.js';
import { formatReceipt, receiptById } from './verbs/receipt.js';
import { ImportFormatError } from '../../engine/src/import/index.js';
import { cursorImportResult, formatCursorImport, formatImport, importResult } from './verbs/import.js';
import { runStatuslineHook } from './verbs/statusline.js';
import { checkFetchEnvironment, fetchQuota, formatQuotaCsv, formatQuotaNdjson, formatQuotaTable, gateLine, quotaResult, receiptLine, type QuotaFetch, type QuotaOutput } from './verbs/quota.js';
import { formatStatuslineSettings, statuslineInstallCommand, statuslineRemoveCommand } from './verbs/statusline-settings.js';
import { formatRateCsv, formatRateNdjson, formatRateTable, rateResult } from './verbs/rate.js';
import { driftResult, formatDriftCsv, formatDriftNdjson, formatDriftTable } from './verbs/drift.js';
import { formatPricesCsv, formatPricesNdjson, formatPricesTable, pricesResult } from './verbs/prices.js';
import { checkPriceSnapshot, priceCheckExit } from '../../engine/src/prices/check.js';
import { CcusageReadError, meetsFailOn, type ReconcileCorrectionInput, type ReconcileOptions } from '../../engine/src/reconcile/index.js';
import { formatReconcileCsv, formatReconcileNdjson, formatReconcileTable, reconcileResult } from './verbs/reconcile.js';
import { formatTelemetry, telemetryCommand } from './verbs/telemetry.js';
import { FEED_CHECK_ENABLED, maybeRunDailyUpdateCheck } from '../../engine/src/update/index.js';
import { formatNewerVersionNotice, formatUpdate, updateResult } from './verbs/update.js';
import { writeSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { setVendorCopyNoticeListener, WasmStoreTooLargeError, WasmStoreWalError } from '../../engine/src/store/index.js';
import { firstRunNoticeShown, maybeSendDailyTelemetry, telemetryValueUnknown } from '../../engine/src/telemetry/index.js';

// Set once stdout has failed: stdout's error then fires only once, and its later drain, close and error never do.
let stdoutFailed = false;
// What stopped the output, where it is not that its reader has gone.
let outputFailure: Error | undefined;
let outputWatched = false;

// The program that reads the output has ended, which is no fault of the command: it goes on, prints no more, and says nothing.
const readerGone = (error: unknown): boolean => ['EPIPE', 'ENOTCONN'].includes((error as NodeJS.ErrnoException).code ?? '');

// Every command's output fails here, once, whichever write it was.
function watchOutput(): void {
  if (outputWatched) return;
  outputWatched = true;
  process.stdout.on('error', (error) => { stdoutFailed = true; if (!readerGone(error)) outputFailure ??= error; });
  process.stderr.on('error', (error) => { if (!readerGone(error)) outputFailure ??= error; });
}

const print = (value: string): void => { if (!stdoutFailed) process.stdout.write(`${value}\n`); };
const warn = (value: string): void => { process.stderr.write(`${value}\n`); };

const telemetryValueLine = 'Unrecognised AIPLANAUDIT_TELEMETRY value: nothing is sent this run, and the saved telemetry setting is now off. Use off to keep it off; to turn it on, set AIPLANAUDIT_TELEMETRY=on, then run aiplanaudit telemetry on.';

// The clean-up's notices, each said once per run (a copy left behind once per folder) on stderr and never through --quiet. Written synchronously, so a line from
// the Ctrl-C or SIGTERM path is out before the signal ends the process.
const listenForVendorCopyNotices = (): void => {
  const said = new Set<string>();
  setVendorCopyNoticeListener((notice) => {
    const key = notice.kind === 'copyLeftBehind' ? `${notice.kind}:${notice.folder}` : notice.kind;
    if (said.has(key)) return;
    said.add(key);
    const line = notice.kind === 'copyLeftBehind'
      ? `A database copy could not be removed from ${notice.folder}`
      : notice.kind === 'copiesFolderUnopened'
        ? `Cannot open ${notice.folder} (${notice.code}); database copies from earlier scans may remain in it`
        : `Leftover copy folders: ${notice.count} in ${notice.folder}; possibly from a scan still running: ${notice.liveCount}${notice.unopenedRuns ? `; folders that could not be opened: ${notice.unopenedRuns.join(', ')}` : ''}`;
    try { writeSync(2, `${line}\n`); } catch { /* stderr is gone */ }
  });
};

const outputError = (error: unknown): Error => error instanceof Error ? error : new Error('stdout write failed');

const writeStdout = async (work: (write: (value: string) => Promise<void>) => Promise<void>): Promise<void> => {
  let failure: Error | undefined;
  const waiting = new Set<(error: Error) => void>();
  const fail = (error: Error): void => {
    failure ??= error;
    stdoutFailed = true;
    for (const reject of waiting) reject(failure);
  };
  const onError = (error: Error): void => { fail(error); };
  const onClose = (): void => {
    const error = new Error('stdout closed before output completed') as NodeJS.ErrnoException;
    error.code = 'EPIPE';
    fail(error);
  };
  process.stdout.on('error', onError);
  process.stdout.on('close', onClose);

  const write = async (value: string): Promise<void> => {
    if (failure) throw failure;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        waiting.delete(rejectWrite);
        process.stdout.off('drain', onDrain);
        action();
      };
      const rejectWrite = (error: Error): void => { finish(() => reject(error)); };
      const onDrain = (): void => { finish(resolve); };
      waiting.add(rejectWrite);
      try {
        const accepted = process.stdout.write(value);
        if (accepted) finish(resolve);
        else if (!settled) process.stdout.once('drain', onDrain);
      } catch (error) {
        fail(outputError(error));
      }
    });
  };

  try {
    await work(write);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (failure) throw failure;
  } finally {
    process.stdout.off('error', onError);
    process.stdout.off('close', onClose);
  }
};

// Resolves once stdout has taken every queued byte, or can take no more. A failed write is known by then.
const stdoutWritten = async (): Promise<void> => {
  if (!stdoutFailed && process.stdout.writableLength > 0) await new Promise<void>((resolve) => { process.stdout.write('', () => resolve()); });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
};

interface AfterCommand {
  command?: ParsedCommand;
  noticeShownBefore?: boolean;
  dailyCommand?: ParsedCommand;
  dailyNoticeShownBefore?: boolean;
}

// The daily telemetry send, then the daily update check, run after the command: its output is written and its exit
// code is fixed first. Neither prints a failure or changes the exit code.
export async function runCli(args: string[]): Promise<number> {
  watchOutput();
  const after: AfterCommand = {};
  let code = await runCommand(args, after);
  await stdoutWritten();
  if (outputFailure) {
    warn(`aiplanaudit: ${outputFailure.message}`);
    code = 3;
  }
  if (after.command) {
    try {
      if (telemetryValueUnknown()) warn(telemetryValueLine);
      await maybeSendDailyTelemetry({ ...(after.command.store ? { storeOverride: after.command.store } : {}),
        cliVersion: await packageVersion(), noticeShownBefore: after.noticeShownBefore ?? false });
    } catch { /* Telemetry must not change command behavior. */ }
  }
  // The run that shows the first-run notice, and any run before it was ever shown, makes no update request.
  if (after.dailyCommand && after.dailyNoticeShownBefore) {
    try {
      const daily = await maybeRunDailyUpdateCheck({ ...(after.dailyCommand.store ? { storeOverride: after.dailyCommand.store } : {}),
        currentVersion: await packageVersion(), enabled: FEED_CHECK_ENABLED, environment: process.env });
      if (daily.status === 'newer' && daily.newerVersion) warn(formatNewerVersionNotice(daily.newerVersion));
    } catch { /* The update check must not change command behavior. */ }
  }
  return code;
}

async function runCommand(args: string[], telemetry: AfterCommand): Promise<number> {
  const jsonRequested = args.includes('--json');
  try {
    const command = parseArgv(args);
    // The statusline hook's output is the chained command's alone (CLI spec 1b), so it says nothing of the copies.
    if (command.verb?.name !== 'statusline') listenForVendorCopyNotices(); else setVendorCopyNoticeListener(undefined);
    if (command.kind === 'rootHelp') { print(renderRootHelp()); return 0; }
    if (command.kind === 'bareVersion') { print(await packageVersion()); return 0; }
    if (command.kind === 'verbHelp' && command.verb) { print(renderVerbHelp(command.verb, command.store)); return 0; }
    if (command.kind === 'manual' && command.verb) { print(renderVerbHelp(command.verb, command.store, true)); return 0; }
    if (command.kind === 'run' && command.fetch) checkFetchEnvironment();
    // Read before the command runs, so a first-run notice this command shows never allows a send in the same run.
    if (isOrdinaryTelemetryCommand(command)) {
      telemetry.command = command;
      telemetry.noticeShownBefore = await firstRunNoticeShown(command.store);
    }
    // The daily update check's own reading of the marker, for its own command set (telemetry included; the statusline
    // hook, update, doctor and version --check left out); it runs in runCli after the command.
    const dailyExcluded = new Set(['statusline', 'update', 'doctor']);
    if (FEED_CHECK_ENABLED && command.kind === 'run' && command.verb && !dailyExcluded.has(command.verb.name)
      && !(command.verb.name === 'version' && command.check)) {
      telemetry.dailyCommand = command;
      telemetry.dailyNoticeShownBefore = telemetry.noticeShownBefore ?? await firstRunNoticeShown(command.store);
    }
    if (command.verb?.name === 'statusline install') {
      const outcome = await statuslineInstallCommand(command.store, command.yes, command.json);
      const output = command.json ? JSON.stringify(outcome.result) : formatStatuslineSettings(outcome.result, outcome);
      if (!command.json && outcome.result.action === 'refused') warn(output); else print(output);
      return outcome.code;
    }
    if (command.verb?.name === 'statusline remove') {
      const outcome = await statuslineRemoveCommand(command.store);
      const output = command.json ? JSON.stringify(outcome.result) : formatStatuslineSettings(outcome.result, outcome);
      if (!command.json && outcome.result.action === 'refused') warn(output); else print(output);
      return outcome.code;
    }
    if (command.verb?.name === 'statusline') return runStatuslineHook(command.store);
    if (command.verb?.name === 'telemetry') {
      const result = await telemetryCommand(command.telemetryAction, command.store, await packageVersion());
      print(command.json ? JSON.stringify(result.document) : formatTelemetry(result));
      return 0;
    }
    if (command.verb?.name === 'version') {
      const result = await versionResult(command.store, command.check);
      print(command.json ? JSON.stringify(result) : formatVersion(result));
      return result.check?.exitCode ?? 0;
    }
    if (command.verb?.name === 'update') {
      const result = await updateResult(command.store, await packageVersion());
      print(command.json ? JSON.stringify(result) : formatUpdate(result));
      return result.feed.exitCode;
    }
    if (command.verb?.name === 'doctor') {
      const result = await doctorResult(command.store);
      print(command.json ? JSON.stringify(result) : formatDoctor(result));
      if (result.feed.exitCode !== 0) return result.feed.exitCode;
      return doctorMeetsFailOn(result.findings, command.failOn) ? 2 : 0;
    }
    if (command.verb?.name === 'sources') {
      const result = await sourcesResult(command.store);
      print(command.json ? JSON.stringify(result) : formatSources(result));
      return 0;
    }
    if (command.verb?.name === 'scan') {
      const result = await executeScan(command.store, command.vendor);
      if (command.vendor) {
        const selected = result.vendors.find((item) => item.vendor === command.vendor);
        if (selected && 'readableHomes' in selected && selected.readableHomes === 0) { warn(`${command.vendor}: no source folder found`); return 2; }
      }
      print(command.json ? JSON.stringify(result) : scanLines(result).join('\n'));
      return 0;
    }
    if (command.verb?.name === 'report') {
      if (!command.noScan) {
        const scan = await executeScan(command.store, command.vendor);
        if (!command.quiet) for (const line of scanLines(scan)) warn(line);
      }
      const options: ReportOptions = {
        by: command.by, tree: command.tree,
        ...(command.since ? { since: command.since } : {}),
        ...(command.until ? { until: command.until } : {}),
        ...(command.vendor ? { vendor: command.vendor } : {}),
        ...(command.account ? { account: command.account } : {}),
        ...(command.machine ? { machine: command.machine } : {}),
        ...(command.model ? { model: command.model } : {}),
        ...(command.timeZone ? { timeZone: command.timeZone } : {}),
      };
      const result = await reportResult(command.store, options, warn, command.noReceipt);
      if (command.json) print(JSON.stringify(result));
      else if (command.csv) { print(formatReportCsv(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
      else if (command.ndjson) { print(formatReportNdjson(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
      else print(formatReportTable(result, command.tree));
      return 0;
    }
    if (command.verb?.name === 'quota') {
      if (command.vendor === 'cursor') { warn('cursor: quota is not available'); return 2; }
      let fetched: QuotaFetch | undefined;
      if (command.fetch) {
        const outcome = await fetchQuota(command.store, command.timeoutSeconds);
        if (outcome.kind === 'interrupted') {
          // The person or the system asked for an end, so neither the daily send nor the update check follows.
          delete telemetry.command;
          delete telemetry.dailyCommand;
          return 128 + osConstants.signals[outcome.signal];
        }
        if (outcome.kind === 'failed') {
          if (command.json) print(JSON.stringify(outcome.error));
          warn(`aiplanaudit: ${outcome.error.message}`);
          return outcome.exitCode;
        }
        fetched = outcome.fetch;
      }
      if (!command.noScan) {
        const scan = await executeScan(command.store, command.vendor);
        if (!command.quiet) for (const line of scanLines(scan)) warn(line);
      }
      const options = {
        ...(command.since ? { since: command.since } : {}), ...(command.until ? { until: command.until } : {}),
        ...(command.vendor ? { vendor: command.vendor } : {}), ...(command.account ? { account: command.account } : {}),
        ...(command.machine ? { machine: command.machine } : {}), ...(command.model ? { model: command.model } : {}),
      };
      const gates = {
        ...(command.maxAge ? { maxAgeSeconds: command.maxAge.seconds, maxAgeText: command.maxAge.text } : {}),
        ...(command.failOver === undefined ? {} : { failOver: command.failOver }),
        ...(command.failOnSeverity ? { failOn: command.failOnSeverity } : {}),
      };
      const { document, verdict, claudeLimitsStored } = await quotaResult(command.store, options, warn, command.noReceipt,
        Object.keys(gates).length > 0 ? gates : undefined);
      // Joined here and only for printing: the receipt is stored by now, without any of it.
      const result: QuotaOutput = { ...document, ...(verdict?.freshness ? { freshness: verdict.freshness } : {}),
        ...(verdict ? { gate: verdict.gate } : {}), ...(fetched ? { fetch: fetched } : {}) };
      if (command.json) print(JSON.stringify(result));
      else if (command.csv) { print(formatQuotaCsv(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
      else if (command.ndjson) { print(formatQuotaNdjson(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
      else print(formatQuotaTable(result, !claudeLimitsStored && (command.vendor ?? 'claude') === 'claude'));
      if (!verdict || verdict.gate.passed) return 0;
      warn(gateLine(verdict, command.vendor ?? '', document.generatedAt, gates));
      return 2;
    }
    if (command.verb?.name === 'rate' || command.verb?.name === 'drift') {
      if (command.vendor === 'cursor') { warn(`cursor: ${command.verb.name} is not available`); return 2; }
      if (!command.noScan) {
        const scan = await executeScan(command.store, command.vendor);
        if (!command.quiet) for (const line of scanLines(scan)) warn(line);
      }
      const options = { ...(command.since ? { since: command.since } : {}), ...(command.until ? { until: command.until } : {}),
        ...(command.vendor ? { vendor: command.vendor } : {}), ...(command.account ? { account: command.account } : {}),
        ...(command.machine ? { machine: command.machine } : {}), ...(command.model ? { model: command.model } : {}),
        ...(command.timeZone ? { timeZone: command.timeZone } : {}) };
      if (command.verb.name === 'rate') {
        const result = await rateResult(command.store, options, warn, command.noReceipt);
        if (command.json) print(JSON.stringify(result));
        else if (command.csv) { print(formatRateCsv(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
        else if (command.ndjson) { print(formatRateNdjson(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
        else print(formatRateTable(result));
      } else {
        const result = await driftResult(command.store, options, warn, command.noReceipt);
        if (command.json) print(JSON.stringify(result));
        else if (command.csv) { print(formatDriftCsv(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
        else if (command.ndjson) { print(formatDriftNdjson(result)); warn(coverageLine(result.coverage)); warn(receiptLine(result.receiptId)); }
        else print(formatDriftTable(result));
      }
      return 0;
    }
    if (command.verb?.name === 'prices') {
      if (command.vendor === 'cursor') { warn('cursor: prices are not available'); return 2; }
      if (!command.noScan) {
        const scan = await executeScan(command.store, command.vendor);
        if (!command.quiet) for (const line of scanLines(scan)) warn(line);
      }
      const result = await pricesResult(command.store, {
        ...(command.since ? { since: command.since } : {}), ...(command.until ? { until: command.until } : {}),
        ...(command.vendor ? { vendor: command.vendor } : {}), ...(command.account ? { account: command.account } : {}),
        ...(command.machine ? { machine: command.machine } : {}), ...(command.model ? { model: command.model } : {}),
      });
      let exitCode: 0 | 2 | 3 = 0;
      if (command.check) {
        result.check = await checkPriceSnapshot();
        exitCode = priceCheckExit(result.check);
        for (const source of result.check.sources) {
          if (source.status !== 'ok') warn(`${source.name}: ${source.status}${source.detail ? ` (${source.detail})` : ''}`);
        }
      }
      if (command.json) print(JSON.stringify(result));
      else if (command.csv) {
        print(formatPricesCsv(result));
      }
      else if (command.ndjson) {
        print(formatPricesNdjson(result));
      }
      else print(formatPricesTable(result));
      return exitCode;
    }
    if (command.verb?.name === 'reconcile') {
      if (!command.ccusage) throw new UsageError('reconcile needs --ccusage <json>');
      if (command.vendor === 'cursor') { warn('cursor: reconcile is not available'); return 2; }
      if (!command.noScan) {
        const scan = await executeScan(command.store, command.vendor);
        if (!command.quiet) for (const line of scanLines(scan)) warn(line);
      }
      const options: ReconcileOptions = {
        ...(command.since ? { since: command.since } : {}), ...(command.until ? { until: command.until } : {}),
        ...(command.vendor ? { vendor: command.vendor } : {}), ...(command.account ? { account: command.account } : {}),
        ...(command.machine ? { machine: command.machine } : {}), ...(command.model ? { model: command.model } : {}),
        ...(command.timeZone ? { timeZone: command.timeZone } : {}), ...(command.failOn ? { failOn: command.failOn } : {}),
      };
      let correction: ReconcileCorrectionInput | undefined;
      if (command.correctDay && command.correctModel && command.correctCategory && command.reason
        && (command.correctTokens !== undefined || command.correctCostMicroUsd !== undefined)) {
        correction = { localDay: command.correctDay, model: command.correctModel, category: command.correctCategory,
          tokenDelta: command.correctTokens ?? 0, costMicroUnitsDelta: command.correctCostMicroUsd ?? 0, reason: command.reason };
      }
      const { document } = await reconcileResult(command.store, command.ccusage, options, correction, warn);
      if (command.json) print(JSON.stringify(document));
      else if (command.csv) { print(formatReconcileCsv(document)); warn(coverageLine(document.coverage)); warn(`receipt ${document.receiptId}`); }
      else if (command.ndjson) { print(formatReconcileNdjson(document)); warn(coverageLine(document.coverage)); warn(`receipt ${document.receiptId}`); }
      else print(formatReconcileTable(document));
      return meetsFailOn(document.findings, command.failOn) ? 2 : 0;
    }
    if (command.verb?.name === 'export') {
      const filters = {
        ...(command.since ? { since: command.since } : {}), ...(command.until ? { until: command.until } : {}),
        ...(command.vendor ? { vendor: command.vendor } : {}), ...(command.account ? { account: command.account } : {}),
        ...(command.machine ? { machine: command.machine } : {}), ...(command.model ? { model: command.model } : {}),
        ...(command.timeZone ? { timeZone: command.timeZone } : {}),
      };
      try {
        await writeStdout(async (writeOutput) => {
          if (command.format === 'html') {
            await streamHtmlExportResult(command.store, filters, writeOutput, warn, command.fullSessionIds);
            await writeOutput('\n');
            return;
          }
          await streamExportResult(command.store, command.format, command.all, filters, writeOutput);
          await writeOutput('\n');
        });
        return 0;
      } catch (error) {
        if (stdoutFailed) return 0;
        throw error;
      }
    }
    if (command.verb?.name === 'import') {
      if (!command.file) throw new UsageError('import needs exactly one file');
      const result = await importResult(command.file, command.store);
      print(command.json ? JSON.stringify(result) : `${formatImport(result)}\nreceipt ${result.receiptId}`);
      return 0;
    }
    if (command.verb?.name === 'cursor import') {
      if (!command.file) throw new UsageError('cursor import needs exactly one file');
      const result = await cursorImportResult(command.file, command.store);
      print(command.json ? JSON.stringify(result) : `${formatCursorImport(result)}\nreceipt ${result.receiptId}`);
      return 0;
    }
    if (command.verb?.name === 'receipt') {
      let id = command.id;
      if (command.receiptFor) {
        const options: ReportOptions = { by: command.by, tree: command.tree,
          ...(command.since ? { since: command.since } : {}), ...(command.until ? { until: command.until } : {}),
          ...(command.vendor ? { vendor: command.vendor } : {}), ...(command.account ? { account: command.account } : {}),
          ...(command.machine ? { machine: command.machine } : {}), ...(command.model ? { model: command.model } : {}),
          ...(command.timeZone ? { timeZone: command.timeZone } : {}) };
        id = (await reportResult(command.store, options, warn)).receiptId ?? undefined;
      }
      if (!id) throw new UsageError('receipt needs an id or --for');
      const receipt = await receiptById(command.store, id);
      if (!receipt) { warn(`aiplanaudit: receipt not found: ${id}`); return 2; }
      print(command.json ? JSON.stringify(receipt) : formatReceipt(receipt));
      return 0;
    }
    throw new UsageError('help must be requested with a target verb');
  } catch (error) {
    if (error instanceof WasmStoreTooLargeError || error instanceof WasmStoreWalError) {
      warn(`aiplanaudit: ${error.message}`);
      return 2;
    }
    if (error instanceof UsageError) {
      warn(`aiplanaudit: ${error.message}`);
      return 1;
    }
    if (error instanceof ImportFormatError) {
      warn(`aiplanaudit: ${error.message}`);
      return 2;
    }
    if (error instanceof CcusageReadError) {
      const code = error.kind === 'ccusageUnreadable' ? 3 : 2;
      if (jsonRequested) print(JSON.stringify({ schema: 'aiplanaudit.reconcile.v1', findings: [
        { kind: error.kind, severity: 'error', detail: error.message },
      ] }));
      else warn(`aiplanaudit: ${error.message}`);
      return code;
    }
    warn(`aiplanaudit: ${error instanceof Error ? error.message : 'unexpected failure'}`);
    return 3;
  }
}
