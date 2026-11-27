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
  store: { path: string; status: 'found' | 'missing'; access: 'read-only' };
  vendorVersions: Array<{ vendor: string; detected: string[]; readerVersion: string | null; status: 'available' | 'not yet'; coverage?: string[] }>;
  networkEndpoints: string[];
  networkSummary: 'prices --check makes a network request. Telemetry sending and update checks are off in this build';
  namedFiles: string[];
  copiedNotQueried: string[];
  cursorDatabaseCopy: string;
  neverRead: string[];
  statusline: { settingsFile: string; settingsAccess: 'install and remove only'; stdin: string; kept: string };
}

export function sourceVersions(store: Awaited<ReturnType<typeof openStore>>): Map<string, Set<string>> {
  const versions = new Map<string, Set<string>>([['claude', new Set()], ['codex', new Set()], ['cursor', new Set()]]);
  for (const event of store.rawEventVersions()) {
    versions.get(event.vendor)?.add(event.vendor === 'cursor'
      ? safeCursorClientVersion(event.sniffedVersion) : event.sniffedVersion);
  }
  return versions;
}

export const CURSOR_COPIED_NOT_QUERIED = [
  'Cursor message text',
  'Cursor auth keys (cursorAuth/*)',
  'Cursor account email',
];

export const CURSOR_DATABASE_COPY = "The whole Cursor state.vscdb is copied on this machine before queries run. The copy goes in the data folder's vendor-copies sub-folder. The copy is removed when the Cursor read ends. Failed removal is retried on the next run that makes a copy or writes the store.";

export const CURSOR_USAGE_FILE_READ = [
  "cursor import reads each row's User cell from the usage CSV you name. It rejects files with more than one user. It keeps nothing from User cells",
  'cursor import reads every PR Author, Repo, PR Number, Cloud Agent ID and Automation ID cell from the usage CSV you name. It keeps one total count of non-blank cells across these five optional columns. Their values are kept only in each stored row hash to prevent duplicates on re-import',
];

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
    store: { path: storeFile(storeOverride), status: exists ? 'found' : 'missing', access: 'read-only' },
    vendorVersions: [
      { vendor: 'claude', detected: [...(versions.get('claude') ?? [])].sort(), readerVersion: CLAUDE_READER_VERSION, status: 'available' },
      { vendor: 'codex', detected: [...(versions.get('codex') ?? [])].sort(), readerVersion: CODEX_READER_VERSION, status: 'available' },
      { vendor: 'cursor', detected: [...(versions.get('cursor') ?? [])].sort(), readerVersion: CURSOR_READER_VERSION,
        status: 'available', ...(cursorCoverage.length > 0 ? { coverage: cursorCoverage } : {}) },
    ],
    networkEndpoints: [PRICE_CHECK_URLS.litellm, PRICE_CHECK_URLS.modelsDev, TELEMETRY_ENDPOINT, RELEASE_FEED_URL],
    networkSummary: 'prices --check makes a network request. Telemetry sending and update checks are off in this build',
    namedFiles: ['reconcile --ccusage reads only the ccusage daily JSON file named by the user',
      'Update checks are off in this build, so update-check.json is not written', ...CURSOR_USAGE_FILE_READ],
    copiedNotQueried: CURSOR_COPIED_NOT_QUERIED,
    cursorDatabaseCopy: CURSOR_DATABASE_COPY,
    neverRead: ['prompt or response text', 'Codex auth.json, history.jsonl and config.toml', 'credentials and keychains',
      'browser cookies', "other apps' data"],
    statusline: { settingsFile: 'the user settings.json selected by CLAUDE_CONFIG_DIR or the home config folder',
      settingsAccess: 'install and remove only', stdin: 'statusline JSON supplied by Claude Code',
      kept: 'rate_limits percentages and reset times only' },
  };
}

export function formatSources(result: SourcesDocument): string {
  return [
    'Local sources:',
    ...result.locations.map((row) => `  ${row.vendor} (${row.environment}, ${row.verification}): ${row.path} [${row.status}]`),
    `Store (read-only): ${result.store.path} [${result.store.status}]`,
    ...result.vendorVersions.map((vendor) => `${vendor.vendor}: ${vendor.status}${vendor.detected.length ? `, versions ${vendor.detected.join(', ')}` : ''}${vendor.coverage?.length ? `; ${vendor.coverage.join('; ')}` : ''}`),
    `Network endpoints: ${result.networkSummary}`,
    'Named files:',
    ...result.namedFiles.map((item) => `  ${item}`),
    `Statusline settings: ${result.statusline.settingsFile} (${result.statusline.settingsAccess})`,
    `Statusline stdin: ${result.statusline.kept}`,
    'Copied fields (never queried or saved to store.db):',
    ...result.copiedNotQueried.map((item) => `  ${item}`),
    `Cursor database copy: ${result.cursorDatabaseCopy}`,
    `Never read: ${result.neverRead.join('; ')}`,
  ].join('\n');
}
