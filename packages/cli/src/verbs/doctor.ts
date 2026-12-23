import { detectedLocations } from '../../../engine/src/readers/claude/detect.js';
import { CLAUDE_READER_VERSION } from '../../../engine/src/readers/claude/schema.js';
import { CODEX_READER_VERSION } from '../../../engine/src/readers/codex/schema.js';
import { readCursorDiagnosticSummary } from '../../../engine/src/readers/cursor/diagnostics.js';
import { safeCursorClientVersion } from '../../../engine/src/readers/cursor/raw.js';
import { CURSOR_READER_VERSION } from '../../../engine/src/readers/cursor/schema.js';
import { getPlatformDetails, resolveOwnFolders } from '../../../engine/src/platform/index.js';
import { inspectLockState, inspectStore, inspectVendorCopies, openStore, storeExists, type LockState } from '../../../engine/src/store/index.js';
import type { StoreInspection } from '../../../engine/src/store/index.js';
import type { VendorCopyLeftovers } from '../../../engine/src/store/copies.js';
import { isUnknownEvent } from '../../../engine/src/readers/unknown.js';
import { readCaptureFailureReport, readInstallRecord } from '../../../engine/src/statusline/index.js';
import { priceSnapshot } from '../../../engine/src/prices/index.js';
import { RECONCILE_SEVERITIES, type ReconcileSeverity } from '../../../engine/src/reconcile/index.js';
import { checkForUpdate, FEED_CHECK_ENABLED, knownNewerVersion, type FeedCheckResult } from '../../../engine/src/update/index.js';
import { packageVersion } from './version.js';

export const DOCTOR_STALE_PRICE_DAYS = 30;
const UNKNOWN_LIMIT_DAYS = 30;

export type DoctorFindingKind = 'storeIntegrity' | 'wasmDriver' | 'storeLock' | 'captureFailure'
  | 'unknownEvents' | 'unparsedLines' | 'busyVendorFile' | 'stalePriceSnapshot' | 'pendingStatusline'
  | 'unknownClaudeLimit' | 'fallbackSqliteDriver' | 'invalidCaptureCounters' | 'leftoverCopies' | 'copiesFolderUnopened';

export interface DoctorFinding {
  kind: DoctorFindingKind;
  severity: ReconcileSeverity;
  detail: string;
  vendor?: string;
  count?: number;
}

interface DoctorFacts {
  store: Pick<StoreInspection, 'exists' | 'integrityCheck' | 'integrityDetail' | 'driver' | 'driverReason'>;
  lock: LockState;
  statusline: { captureFailures: Record<string, number>; state: 'pending' | 'committed' | null;
    operation: 'install' | 'remove' | null; captureCountersValid: boolean };
  vendors: Array<{ vendor: string; unknownEvents: number; unknownByKind?: Record<string, number>; unparsedLines: number; busyLogs: number }>;
  priceSnapshot: { ageDays: number };
  leftoverCopies?: { count: number; folderError?: undefined } | { folderError: string };
  unknownClaudeLimits?: string[];
  newerVersion?: string | null;
}

export interface DoctorResult {
  schema: 'aiplanaudit.doctor.v1';
  productVersion: string;
  platform: string;
  isWsl: boolean;
  nodeVersion: string;
  generatedAt: string;
  store: StoreInspection;
  lock: LockState;
  statusline: { installed: boolean; state: 'pending' | 'committed' | null; operation: 'install' | 'remove' | null;
    chainedCommand: boolean; captureFailures: Record<string, number>; lastObservationAt: string | null };
  quotaObservations: Array<{ vendor: string; source: string; count: number }>;
  vendors: Array<{ vendor: string; readerVersion: string | null; versions: string[]; unknownEvents: number; unknownByKind: Record<string, number>; unparsedLines: number;
    busyLogs: number; conversationsWithoutTokens: number; joinedRecords: number; recordsSeenForJoin: number;
    joinRate: number; equalityMatches: number; failedCopies: number; ambiguousTimes: number;
    unknownExtraHeaders: number; nonBlankOptionalCells: number;
    tokenMismatches: number; paths: Array<{ path: string; status: string; verification: string }> }>;
  priceSnapshot: { id: string; retrievedAt: string; ageDays: number };
  feed: FeedCheckResult;
  // Copy folders the clean-up would leave in the data folder's vendor-copies folder; liveCount of them look live.
  // folderError, in place of the counts, when the folder exists but could not be opened; unopenedRuns names counted run folders not opened.
  leftoverCopies: VendorCopyLeftovers;
  findings: DoctorFinding[];
}

function snapshotAgeDays(retrievedAt: string, now: Date): number {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.max(0, Math.floor((today - Date.parse(`${retrievedAt}T00:00:00.000Z`)) / 86_400_000));
}

const kindCounts = (kinds: Record<string, number>): string => Object.entries(kinds).sort(([left], [right]) => left.localeCompare(right))
  .map(([kind, count]) => `${kind}: ${count}`).join(', ');

export function doctorFindings(facts: DoctorFacts): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  if (facts.store.exists && facts.store.integrityCheck === 'failed') {
    findings.push({ kind: 'storeIntegrity', severity: 'error',
      detail: facts.store.integrityDetail ?? 'the read-only integrity check did not return ok' });
  }
  if (facts.store.driver === 'sql.js') {
    // A person who asked for the fallback gets information; a machine where the main driver did not load gets a warning.
    findings.push(facts.store.driverReason.startsWith('forced by ')
      ? { kind: 'wasmDriver', severity: 'info', detail: 'the WASM SQLite fallback is in use without WAL' }
      : { kind: 'fallbackSqliteDriver', severity: 'warn', detail: 'the main SQLite driver is unavailable, so the WASM SQLite fallback is in use. It refuses stores larger than 64 MiB' });
  }
  if (facts.lock.kind !== 'none') {
    const severity: ReconcileSeverity = facts.lock.kind === 'unreadable' ? 'error'
      : facts.lock.kind === 'deadLocal' || ((facts.lock.kind === 'remote') && facts.lock.stale) ? 'warn' : 'info';
    findings.push({ kind: 'storeLock', severity, detail: `store lock state is ${facts.lock.kind}` });
  }
  for (const [kind, count] of Object.entries(facts.statusline.captureFailures).sort()) {
    if (count > 0) findings.push({ kind: 'captureFailure', severity: 'warn', detail: `${kind} capture failures`, count });
  }
  if (facts.statusline.state === 'pending') findings.push({ kind: 'pendingStatusline', severity: 'warn',
    detail: `a statusline ${facts.statusline.operation ?? 'install'} was interrupted` });
  if (!facts.statusline.captureCountersValid) findings.push({ kind: 'invalidCaptureCounters', severity: 'warn',
    detail: 'the statusline capture counters file has an invalid shape' });
  for (const vendor of facts.vendors) {
    if (vendor.unknownEvents > 0) findings.push({ kind: 'unknownEvents', severity: 'warn', vendor: vendor.vendor,
      detail: 'unknown event kinds kept: {kinds}. Your totals may be low if these events contain usage'.replace('{kinds}', () => kindCounts(vendor.unknownByKind ?? {})), count: vendor.unknownEvents });
    if (vendor.unparsedLines > 0) findings.push({ kind: 'unparsedLines', severity: 'warn', vendor: vendor.vendor,
      detail: 'lines could not be parsed', count: vendor.unparsedLines });
    if (vendor.busyLogs > 0) findings.push({ kind: 'busyVendorFile', severity: 'warn', vendor: vendor.vendor,
      detail: 'vendor database reads were skipped while busy', count: vendor.busyLogs });
  }
  if (facts.unknownClaudeLimits?.length) findings.push({ kind: 'unknownClaudeLimit', severity: 'info', vendor: 'claude',
    detail: 'unrecognised limit kinds stored and shown under their own names: {kinds}'.replace('{kinds}', () => facts.unknownClaudeLimits?.join(', ') ?? '') });
  if (facts.priceSnapshot.ageDays > DOCTOR_STALE_PRICE_DAYS) {
    // A warning only where there is something to do about it.
    const days = String(facts.priceSnapshot.ageDays);
    findings.push(facts.newerVersion
      ? { kind: 'stalePriceSnapshot', severity: 'warn', detail: 'price snapshot is {days} days old. Update to AI Plan Audit {version} for new prices: npm install -g aiplanaudit'
        .replace('{days}', days).replace('{version}', facts.newerVersion) }
      : { kind: 'stalePriceSnapshot', severity: 'info', detail: 'price snapshot is {days} days old; no newer version is known'.replace('{days}', days) });
  }
  if (facts.leftoverCopies?.folderError !== undefined) findings.push({ kind: 'copiesFolderUnopened', severity: 'warn',
    detail: 'cannot open the vendor-copies sub-folder of the data folder; database copies may remain in it' });
  const leftoverCount = facts.leftoverCopies?.folderError === undefined ? facts.leftoverCopies?.count ?? 0 : 0;
  if (leftoverCount > 0) findings.push({ kind: 'leftoverCopies', severity: 'warn',
    detail: 'Database copy folders remain in the vendor-copies sub-folder of the data folder', count: leftoverCount });
  return findings;
}

export function doctorMeetsFailOn(findings: DoctorFinding[], threshold: ReconcileSeverity | undefined): boolean {
  if (!threshold) return false;
  const rank = (severity: ReconcileSeverity): number => RECONCILE_SEVERITIES.indexOf(severity);
  return findings.some((finding) => rank(finding.severity) >= rank(threshold));
}

export async function doctorResult(
  store?: string,
  now = new Date(),
  feedCheck: typeof checkForUpdate = checkForUpdate,
  readPackageVersion: typeof packageVersion = packageVersion,
): Promise<DoctorResult> {
  const details = getPlatformDetails();
  const locations = await detectedLocations();
  const facts = new Map<string, { versions: Set<string>; unknownEvents: number; unknownByKind: Record<string, number>; unparsedLines: number }>();
  let busyLogs = 0;
  let cursorJoin = { conversationsWithoutTokens: 0, joinedRecords: 0, recordsSeenForJoin: 0, equalityMatches: 0, failedCopies: 0 };
  let cursorDiagnostic = { versions: [] as string[], ambiguousTimes: 0 };
  let cursorImport = { unknownExtraHeaders: 0, nonBlankOptionalCells: 0, tokenMismatches: 0 };
  let lastObservationAt: string | null = null;
  const observationCounts = new Map<string, number>();
  let unknownClaudeLimits: string[] = [];
  if (await storeExists(store)) {
    try {
      const opened = await openStore({ ...(store ? { storeOverride: store } : {}), readonly: true });
      try {
        for (const event of opened.rawEventAggregates()) {
          const item = facts.get(event.vendor) ?? { versions: new Set<string>(), unknownEvents: 0, unknownByKind: {}, unparsedLines: 0 };
          item.versions.add(event.vendor === 'cursor' ? safeCursorClientVersion(event.sniffedVersion) : event.sniffedVersion);
          item.unparsedLines += event.unparsedLines;
          if (isUnknownEvent(event.vendor, event.eventKind)) {
            item.unknownEvents += event.count;
            item.unknownByKind[event.eventKind] = (item.unknownByKind[event.eventKind] ?? 0) + event.count;
          }
          facts.set(event.vendor, item);
        }
        busyLogs = Number(opened.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'codexBusyLogs'")?.value ?? 0);
        const cursorJoinValue = opened.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'cursorJoinSummary'")?.value;
        if (cursorJoinValue) {
          try {
            const parsed = JSON.parse(cursorJoinValue) as Partial<typeof cursorJoin>;
            cursorJoin = Object.fromEntries(Object.keys(cursorJoin).map((key) => [key,
              Number.isFinite(parsed[key as keyof typeof cursorJoin]) ? Number(parsed[key as keyof typeof cursorJoin]) : 0,
            ])) as unknown as typeof cursorJoin;
          } catch { /* a malformed diagnostic value is ignored */ }
        }
        cursorDiagnostic = readCursorDiagnosticSummary(opened);
        const cursorImportValue = opened.database.get<{ value: string }>("SELECT value FROM meta WHERE key = 'cursorImportSummary'")?.value;
        if (cursorImportValue) {
          try {
            const parsed = JSON.parse(cursorImportValue) as Partial<typeof cursorImport>;
            cursorImport = Object.fromEntries(Object.keys(cursorImport).map((key) => [key,
              Number.isFinite(parsed[key as keyof typeof cursorImport]) ? Number(parsed[key as keyof typeof cursorImport]) : 0,
            ])) as unknown as typeof cursorImport;
          } catch { /* a malformed diagnostic value is ignored */ }
        }
        const observations = opened.quotaObservations();
        lastObservationAt = observations.map((row) => row.observedAt).sort().at(-1) ?? null;
        // A fetched limit of a kind this version does not know is the only one stored without a window length.
        const recent = now.getTime() - UNKNOWN_LIMIT_DAYS * 86_400_000;
        unknownClaudeLimits = [...new Set(observations.filter((row) => row.source === 'claudeUsage' && row.windowMinutes === null
          && Date.parse(row.observedAt) >= recent).map((row) => row.windowLabel))].sort();
        for (const row of observations) observationCounts.set(`${row.vendor}:${row.source}`, (observationCounts.get(`${row.vendor}:${row.source}`) ?? 0) + 1);
      } finally { await opened.close(); }
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('schemaVersion must be a finite integer'))) throw error;
    }
  }
  const install = await readInstallRecord(store).catch(() => undefined);
  const capture = await readCaptureFailureReport(store);
  const storeInspection = await inspectStore(store);
  const price = { id: priceSnapshot.snapshotId, retrievedAt: priceSnapshot.retrievedAt,
    ageDays: snapshotAgeDays(priceSnapshot.retrievedAt, now) };
  const productVersion = await readPackageVersion();
  const result: DoctorResult = {
    schema: 'aiplanaudit.doctor.v1',
    productVersion,
    generatedAt: now.toISOString(),
    platform: `${details.platform} ${details.release} (${details.arch})`,
    isWsl: details.isWsl,
    nodeVersion: process.version,
    store: storeInspection,
    lock: await inspectLockState(resolveOwnFolders(store).data),
    statusline: { installed: install?.state === 'committed', state: install?.state ?? null,
      operation: install?.operation ?? null, chainedCommand: Boolean(install?.previousCommand),
      captureFailures: capture.counts, lastObservationAt },
    quotaObservations: [...observationCounts.entries()].map(([key, count]) => {
      const [vendor = '', source = ''] = key.split(':'); return { vendor, source, count };
    }),
    vendors: ['claude', 'codex', 'cursor'].map((vendor) => ({
      vendor,
      readerVersion: vendor === 'claude' ? CLAUDE_READER_VERSION
        : vendor === 'codex' ? CODEX_READER_VERSION : CURSOR_READER_VERSION,
      versions: [...new Set([...(facts.get(vendor)?.versions ?? []), ...(vendor === 'cursor' ? cursorDiagnostic.versions : [])])].sort(),
      unknownEvents: facts.get(vendor)?.unknownEvents ?? 0, unknownByKind: facts.get(vendor)?.unknownByKind ?? {},
      unparsedLines: facts.get(vendor)?.unparsedLines ?? 0, busyLogs: vendor === 'codex' ? busyLogs : 0,
      conversationsWithoutTokens: vendor === 'cursor' ? cursorJoin.conversationsWithoutTokens : 0,
      joinedRecords: vendor === 'cursor' ? cursorJoin.joinedRecords : 0,
      recordsSeenForJoin: vendor === 'cursor' ? cursorJoin.recordsSeenForJoin : 0,
      joinRate: vendor === 'cursor' && cursorJoin.recordsSeenForJoin > 0
        ? cursorJoin.joinedRecords / cursorJoin.recordsSeenForJoin : 0,
      equalityMatches: vendor === 'cursor' ? cursorJoin.equalityMatches : 0,
      failedCopies: vendor === 'cursor' ? cursorJoin.failedCopies : 0,
      ambiguousTimes: vendor === 'cursor' ? cursorDiagnostic.ambiguousTimes : 0,
      unknownExtraHeaders: vendor === 'cursor' ? cursorImport.unknownExtraHeaders : 0,
      nonBlankOptionalCells: vendor === 'cursor' ? cursorImport.nonBlankOptionalCells : 0,
      tokenMismatches: vendor === 'cursor' ? cursorImport.tokenMismatches : 0,
      paths: locations.filter((row) => row.vendor === vendor).map((row) => ({ path: row.path, status: row.status ?? 'missing', verification: row.verification })),
    })),
    priceSnapshot: price,
    feed: await feedCheck({ currentVersion: productVersion, enabled: FEED_CHECK_ENABLED, environment: process.env }),
    leftoverCopies: inspectVendorCopies(resolveOwnFolders(store).data),
    findings: [],
  };
  result.findings = doctorFindings({ ...result, unknownClaudeLimits, newerVersion: await knownNewerVersion(result.feed, productVersion, store), statusline: { ...result.statusline, captureCountersValid: capture.valid } });
  return result;
}

export function formatDoctor(result: DoctorResult): string {
  const lock = result.lock.kind === 'none' ? 'none'
    : result.lock.kind === 'liveLocal' ? `held by live local pid ${result.lock.pid}`
    : result.lock.kind === 'deadLocal' ? `held by ended local pid ${result.lock.pid}`
    : result.lock.kind === 'remote' ? `held by another host, age ${Math.round(result.lock.ageMs / 1_000)}s${result.lock.stale ? ', stale' : ''}`
    : `unreadable, age ${Math.round(result.lock.ageMs / 1_000)}s, stale after five minutes${result.lock.stale ? ', stale' : ''}`;
  return [
    `Platform: ${result.platform}${result.isWsl ? ' (WSL)' : ''}`,
    `Node: ${result.nodeVersion}`,
    `Store: ${result.store.path} (${result.store.exists ? `schema ${result.store.schemaVersion}` : 'no store yet'})`,
    `Driver: ${result.store.driver} (${result.store.driverReason})`,
    `WAL: ${result.store.wal ? 'available' : 'unavailable with this driver'}`,
    `Integrity: ${result.store.integrityCheck}${result.store.integrityDetail && result.store.integrityCheck === 'failed' ? ` (${result.store.integrityDetail})` : ''}`,
    `Store size: ${result.store.sizeBytes} ${result.store.sizeBytes === 1 ? 'byte' : 'bytes'}`,
    `Lock: ${lock}`,
    `Statusline: ${result.statusline.installed ? 'installed by this CLI' : 'not installed by this CLI'}; state ${result.statusline.state ?? 'none'}; operation ${result.statusline.operation ?? 'none'}; ${result.statusline.chainedCommand ? 'chained command' : 'no chained command'}; latest quota observation from any source ${result.statusline.lastObservationAt ?? 'none'}; capture failures ${Object.values(result.statusline.captureFailures).reduce((sum, count) => sum + count, 0)}`,
    `Capture failures: ${Object.entries(result.statusline.captureFailures).sort().map(([kind, count]) => `${kind}=${count}`).join(', ') || 'none'}`,
    `Quota observations: ${result.quotaObservations.map((row) => `${row.vendor}/${row.source}=${row.count}`).join(', ') || 'none'}`,
    `Price snapshot: ${result.priceSnapshot.id}; retrieved ${result.priceSnapshot.retrievedAt}; age ${result.priceSnapshot.ageDays} ${result.priceSnapshot.ageDays === 1 ? 'day' : 'days'}`,
    `Feed: ${result.feed.detail}`,
    ...(!result.leftoverCopies ? [] : result.leftoverCopies.folderError !== undefined
      ? [`Leftover copy folders: count unknown; cannot open ${result.leftoverCopies.folder} (${result.leftoverCopies.folderError})`]
      : [`Leftover copy folders: ${result.leftoverCopies.count}; possibly from a scan still running: ${result.leftoverCopies.liveCount}; folder: ${result.leftoverCopies.folder}${result.leftoverCopies.unopenedRuns ? `; folders that could not be opened: ${result.leftoverCopies.unopenedRuns.join(', ')}` : ''}`]),
    ...result.vendors.map((vendor) => `${vendor.vendor}: reader ${vendor.readerVersion ?? 'not yet'}; ${vendor.paths.filter((item) => item.status === 'found').length} ${vendor.paths.filter((item) => item.status === 'found').length === 1 ? 'path' : 'paths'} found; versions ${vendor.versions.join(', ') || 'unknown'}; ${vendor.unknownEvents} unknown; ${vendor.unparsedLines} unparsed${vendor.busyLogs ? `; ${vendor.busyLogs} busy logs_2.sqlite` : ''}${vendor.vendor === 'cursor' ? `; join rate ${vendor.joinedRecords}/${vendor.recordsSeenForJoin}; ${vendor.equalityMatches} ${vendor.equalityMatches === 1 ? 'equality match' : 'equality matches'}; ${vendor.conversationsWithoutTokens} ${vendor.conversationsWithoutTokens === 1 ? 'conversation with no tokens' : 'conversations with no tokens'}; ${vendor.failedCopies} ${vendor.failedCopies === 1 ? 'failed copy' : 'failed copies'}; ${vendor.ambiguousTimes} ${vendor.ambiguousTimes === 1 ? 'ambiguous time' : 'ambiguous times'}; ${vendor.unknownExtraHeaders} ${vendor.unknownExtraHeaders === 1 ? 'unknown usage header' : 'unknown usage headers'}; ${vendor.nonBlankOptionalCells} ${vendor.nonBlankOptionalCells === 1 ? 'non-blank optional usage cell' : 'non-blank optional usage cells'}; ${vendor.tokenMismatches} ${vendor.tokenMismatches === 1 ? 'token mismatch' : 'token mismatches'}` : ''}`),
    `Findings: ${result.findings.map((finding) => `${finding.severity}/${finding.kind}${finding.vendor ? `/${finding.vendor}` : ''}${finding.count === undefined ? '' : `=${finding.count}`}`).join(', ') || 'none'}`,
    ...result.findings.map((finding) => `${finding.severity}/${finding.kind}${finding.vendor ? `/${finding.vendor}` : ''}: ${finding.detail}`),
  ].join('\n');
}
