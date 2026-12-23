import {
  FEED_CHECK_ENABLED,
  performUpdate,
  type FeedCheckResult,
  type RawEventManifestRow,
  type ReparseResult,
} from '../../../engine/src/update/index.js';

export interface UpdateDocument {
  schema: 'aiplanaudit.update.v1';
  currentVersion: string;
  feed: FeedCheckResult;
  wouldReparse: RawEventManifestRow[];
  reparse: ReparseResult;
  updatePath: 'npm';
}

export async function updateResult(storeOverride: string | undefined, currentVersion: string): Promise<UpdateDocument> {
  const result = await performUpdate({ ...(storeOverride ? { storeOverride } : {}), currentVersion, enabled: FEED_CHECK_ENABLED, environment: process.env });
  return { schema: 'aiplanaudit.update.v1', currentVersion, ...result, updatePath: 'npm' };
}

export function formatNewerVersionNotice(version: string, notesUrl?: string): string {
  return `${'AI Plan Audit {version} is available. Run npm install -g aiplanaudit to update.'.replace('{version}', version)}${notesUrl ? ` Notes: ${notesUrl}` : ''}`;
}

export function formatUpdate(result: UpdateDocument): string {
  const candidates = !result.feed.feed
    ? 'The release file was not read, so this command could not check which of your raw events newer readers could parse again.'
    : result.wouldReparse.length === 0
      ? 'None of your raw events need newer readers to be parsed again.'
      : result.wouldReparse.map((row) => `${row.vendor}: ${row.count} from ${row.fromReaderVersions.join(', ')} to ${row.targetReaderVersion}`).join('\n');
  return [
    `Current version: ${result.currentVersion}`,
    `Feed: ${result.feed.detail}`,
    candidates,
    `Re-parsed with built-in readers: ${result.reparse.attempted} attempted, ${result.reparse.eventsConverted} converted, ${result.reparse.recordsAdded} ${result.reparse.recordsAdded === 1 ? 'record' : 'records'} added, ${result.reparse.recordsUpdated} ${result.reparse.recordsUpdated === 1 ? 'record' : 'records'} updated, ${result.reparse.remaining} of those still unparsed`,
    'To update, run npm install -g aiplanaudit',
  ].join('\n');
}
