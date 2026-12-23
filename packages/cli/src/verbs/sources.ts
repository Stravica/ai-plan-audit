import { detectedLocations } from '../../../engine/src/readers/claude/detect.js';
import { CLAUDE_READER_VERSION } from '../../../engine/src/readers/claude/schema.js';
import { CODEX_READER_VERSION } from '../../../engine/src/readers/codex/schema.js';
import { CURSOR_READER_VERSION } from '../../../engine/src/readers/cursor/schema.js';
import { cursorCoverageSentences, hasCursorLogRecords, readCursorCoverageSummary } from '../../../engine/src/readers/cursor/coverage.js';
import { readCursorDiagnosticSummary } from '../../../engine/src/readers/cursor/diagnostics.js';
import { safeCursorClientVersion } from '../../../engine/src/readers/cursor/raw.js';
import { openStore, storeExists, storeFile } from '../../../engine/src/store/index.js';
import { PRICE_CHECK_URLS } from '../../../engine/src/prices/check.js';
import { TELEMETRY_ENDPOINT } from '../../../engine/src/telemetry/index.js';
import { RELEASE_FEED_URL } from '../../../engine/src/update/index.js';

export interface SourcesDocument {
  schema: 'aiplanaudit.sources.v1';
  locations: Awaited<ReturnType<typeof detectedLocations>>;
  store: { path: string; status: 'found' | 'missing'; access: 'read-only; stores from any older version are upgraded first' };
  vendorVersions: Array<{ vendor: string; detected: string[]; readerVersion: string | null; status: 'available' | 'not yet'; coverage?: string[] }>;
  networkEndpoints: string[];
  networkSummary: 'quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them';
  namedFiles: string[];
  copiedNotSaved: string[];
  cursorDatabaseCopy: string;
  codexDatabaseCopy: string;
  readNotKept: string[];
  neverRead: string[];
  statusline: { settingsFile: string; settingsAccess: 'install and remove only'; stdin: string; kept: string };
  quotaFetch: { kept: string };
}

export function sourceVersions(store: Awaited<ReturnType<typeof openStore>>): Map<string, Set<string>> {
  const versions = new Map<string, Set<string>>([['claude', new Set()], ['codex', new Set()], ['cursor', new Set()]]);
  for (const event of store.rawEventVersions()) {
    versions.get(event.vendor)?.add(event.vendor === 'cursor'
      ? safeCursorClientVersion(event.sniffedVersion) : event.sniffedVersion);
  }
  return versions;
}

export const CURSOR_COPIED_NOT_SAVED = [
  'Cursor message text',
  'Cursor auth keys (cursorAuth/*)',
  'Cursor account email',
];

export const CURSOR_DATABASE_COPY = "The whole Cursor state.vscdb is copied on this machine before queries run. The copy goes in the data folder's vendor-copies sub-folder. The tool tries to remove the copy and reports any failure with its folder on stderr. Later runs that make a copy or open the store for writing try to remove leftover folders made by the tool, excluding those with other files or a process that appears to be running. Leftover folders can outlast the next scan; stderr and doctor count them and name any run folders that cannot be opened. If vendor-copies cannot be opened or listed, stderr and doctor report its path and error code instead of a count.";

export const CODEX_DATABASE_COPY = "Where logs_2.sqlite exists, each Codex scan copies it whole with any -wal and -shm files. The copy goes in the data folder's vendor-copies sub-folder. The query returns only thread_id and service_tier from logs rows to fill in service tiers on usage records. The tool tries to remove the copy and reports any failure with its folder on stderr. Later runs that make a copy or open the store for writing try to remove leftover folders made by the tool, excluding those with other files or a process that appears to be running. Leftover folders can outlast the next scan; stderr and doctor count them and name any run folders that cannot be opened. If vendor-copies cannot be opened or listed, stderr and doctor report its path and error code instead of a count.";

export const READ_NOT_KEPT = [
  'Claude Code prompt and reply text: transcript lines are parsed whole; only usage fields and related metadata are kept.',
  'Codex prompt and reply text: rollout lines are parsed whole; only usage fields and related metadata are kept.',
  'Cursor message text: queries parse whole composerData and user-turn rows, returning only conversation ids, times, model names and context token counts.',
];

export const CURSOR_USAGE_FILE_READ = [
  "cursor import reads each row's User cell from the usage CSV you name. It rejects files with more than one user. It keeps nothing from User cells",
  'cursor import reads every PR Author, Repo, PR Number, Cloud Agent ID and Automation ID cell from the usage CSV you name. It keeps one total count of non-blank cells across these five optional columns. Their values are kept only in each stored row hash to prevent duplicates on re-import',
];

const KEPT_FROM_FETCH = 'Kept from quota --fetch: limit kind, percentage used, reset time, scope, severity and call time';

export async function sourcesResult(storeOverride?: string): Promise<SourcesDocument> {
  const exists = await storeExists(storeOverride);
  const versions = new Map<string, Set<string>>([['claude', new Set()], ['codex', new Set()], ['cursor', new Set()]]);
  let cursorCoverage: string[] = [];
  if (exists) {
    const store = await openStore({ ...(storeOverride ? { storeOverride } : {}), readonly: true });
    try {
      for (const [vendor, detected] of sourceVersions(store)) versions.set(vendor, detected);
      for (const version of readCursorDiagnosticSummary(store).versions) versions.get('cursor')?.add(version);
      const summary = readCursorCoverageSummary(store);
      const billedUsageSpans = store.cursorBilledUsageSpans();
      cursorCoverage = cursorCoverageSentences({
        ...summary,
        hasLogRecords: hasCursorLogRecords(store),
        ...(billedUsageSpans.length > 0 ? { billedUsageSpans } : {}),
      });
    } finally { await store.close(); }
  }
  return {
    schema: 'aiplanaudit.sources.v1',
    locations: await detectedLocations(),
    store: { path: storeFile(storeOverride), status: exists ? 'found' : 'missing', access: 'read-only; stores from any older version are upgraded first' },
    vendorVersions: [
      { vendor: 'claude', detected: [...(versions.get('claude') ?? [])].sort(), readerVersion: CLAUDE_READER_VERSION, status: 'available' },
      { vendor: 'codex', detected: [...(versions.get('codex') ?? [])].sort(), readerVersion: CODEX_READER_VERSION, status: 'available' },
      { vendor: 'cursor', detected: [...(versions.get('cursor') ?? [])].sort(), readerVersion: CURSOR_READER_VERSION,
        status: 'available', ...(cursorCoverage.length > 0 ? { coverage: cursorCoverage } : {}) },
    ],
    networkEndpoints: [PRICE_CHECK_URLS.litellm, PRICE_CHECK_URLS.modelsDev, TELEMETRY_ENDPOINT, RELEASE_FEED_URL],
    networkSummary: 'quota --fetch starts Claude Code, which makes its own request to Anthropic. prices --check makes a network request. Telemetry sends one snapshot for each UTC day (today and any kept days) in at most one send run per UTC day, after ordinary command output. The daily update check makes one plain request for the release file after ordinary command output, at most once every 24 hours. Unless you turn checks off, version --check, doctor and update each request the file whenever you run them',
    namedFiles: ['reconcile --ccusage reads the named ccusage daily JSON file and scans vendor files first unless --no-scan is passed',
      'update-check.json records the check time and any newer version on your machine only, unless checks are off', ...CURSOR_USAGE_FILE_READ],
    copiedNotSaved: CURSOR_COPIED_NOT_SAVED,
    cursorDatabaseCopy: CURSOR_DATABASE_COPY,
    codexDatabaseCopy: CODEX_DATABASE_COPY,
    readNotKept: READ_NOT_KEPT,
    neverRead: ['Codex auth.json, history.jsonl and config.toml', 'keychains',
      'browser cookies', "other apps' data"],
    statusline: { settingsFile: 'the user settings.json selected by CLAUDE_CONFIG_DIR or the home config folder',
      settingsAccess: 'install and remove only', stdin: 'statusline JSON supplied by Claude Code',
      kept: 'rate_limits percentages and reset times only' },
    quotaFetch: { kept: KEPT_FROM_FETCH.slice(KEPT_FROM_FETCH.indexOf(': ') + 2) },
  };
}

export function formatSources(result: SourcesDocument): string {
  return [
    'Local sources:',
    ...result.locations.map((row) => `  ${row.vendor} (${row.environment}, ${row.verification}): ${row.path} [${row.status}]`),
    `Store (read-only; stores from any older version are upgraded first): ${result.store.path} [${result.store.status}]`,
    ...result.vendorVersions.map((vendor) => `${vendor.vendor}: ${vendor.status}${vendor.detected.length ? `, versions ${vendor.detected.join(', ')}` : ''}${vendor.coverage?.length ? `; ${vendor.coverage.join('; ')}` : ''}`),
    `Network endpoints: ${result.networkSummary}`,
    'Named files:',
    ...result.namedFiles.map((item) => `  ${item}`),
    `Statusline settings: ${result.statusline.settingsFile} (${result.statusline.settingsAccess})`,
    `Kept from statusline input: ${result.statusline.kept}`,
    KEPT_FROM_FETCH,
    'Copied fields (never saved to store.db):',
    ...result.copiedNotSaved.map((item) => `  ${item}`),
    `Cursor database copy: ${result.cursorDatabaseCopy}`,
    `Codex database copy: ${result.codexDatabaseCopy}`,
    'Message text read but not kept:',
    ...result.readNotKept.map((item) => `  ${item}`),
    `Never read: ${result.neverRead.join('; ')}`,
  ].join('\n');
}
