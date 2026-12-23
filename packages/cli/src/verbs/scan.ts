import { scanClaude, type ScanSummary } from '../../../engine/src/readers/claude/read.js';
import { scanCodex, type CodexScanSummary } from '../../../engine/src/readers/codex/read.js';
import { scanCursor, type CursorScanSummary } from '../../../engine/src/readers/cursor/read.js';
import { cursorCoverageSentences, hasCursorLogRecords } from '../../../engine/src/readers/cursor/coverage.js';
import { openStore } from '../../../engine/src/store/index.js';
import { showFirstRunNotice } from '../notice.js';

export interface ScanDocument {
  schema: 'aiplanaudit.scan.v1';
  vendors: Array<ScanSummary | CodexScanSummary | CursorScanSummary>;
}

const cursorLogRecordState = new WeakMap<CursorScanSummary, boolean>();

export const scanLine = (summary: ScanSummary | CodexScanSummary | CursorScanSummary): string =>
  `${summary.vendor}: ${summary.filesSeen} ${summary.filesSeen === 1 ? 'file' : 'files'} seen, ${summary.recordsAdded} ${summary.recordsAdded === 1 ? 'record' : 'records'} added, ${summary.recordsUpdated} ${summary.recordsUpdated === 1 ? 'record' : 'records'} updated, ${summary.unknownEvents} unknown ${summary.unknownEvents === 1 ? 'event' : 'events'}, ${summary.cursorsAdvanced} ${summary.cursorsAdvanced === 1 ? 'cursor' : 'cursors'} advanced${summary.filesSkipped ? `, ${summary.filesSkipped} ${summary.filesSkipped === 1 ? 'file' : 'files'} skipped` : ''}${summary.vendor === 'codex' && summary.busyLogs ? `, ${summary.busyLogs} busy logs_2.sqlite` : ''}${summary.vendor === 'cursor' ? `, earliest log date ${summary.earliestLogDate ?? 'none'}, join rate ${summary.joinedRecords}/${summary.recordsSeenForJoin}, ${summary.equalityMatches} equality ${summary.equalityMatches === 1 ? 'match' : 'matches'}, ${summary.conversationsWithoutTokens} ${summary.conversationsWithoutTokens === 1 ? 'conversation' : 'conversations'} with no tokens${cursorCoverageSentences({ conversations: summary.conversations, earliestConversationDate: summary.earliestConversationDate, earliestLogDate: summary.earliestLogDate, recordsSeenForJoin: summary.recordsSeenForJoin, hasLogRecords: cursorLogRecordState.get(summary) ?? summary.recordsSeenForJoin > 0, ...(summary.billedUsageSpans ? { billedUsageSpans: summary.billedUsageSpans } : summary.billedUsage ? { billedUsage: summary.billedUsage } : {}) }).map((sentence) => `; ${sentence}`).join('')}` : ''}`;

export const existingRecordIds = (store: Awaited<ReturnType<typeof openStore>>): ReadonlySet<string> =>
  new Set(store.recordIds());

export async function executeScan(storeOverride?: string, vendor?: string): Promise<ScanDocument> {
  const store = await openStore(storeOverride ? { storeOverride } : {});
  try {
    await showFirstRunNotice(storeOverride);
    const knownRecordIds = existingRecordIds(store);
    const vendors: ScanDocument['vendors'] = [];
    await store.transaction(async () => {
      if (!vendor || vendor === 'claude') vendors.push(await scanClaude(store, process.env, knownRecordIds));
      if (!vendor || vendor === 'codex') vendors.push(await scanCodex(store, process.env, knownRecordIds));
      if (!vendor || vendor === 'cursor') {
        const summary = await scanCursor(store, process.env, knownRecordIds);
        cursorLogRecordState.set(summary, hasCursorLogRecords(store));
        vendors.push(summary);
      }
    });
    return { schema: 'aiplanaudit.scan.v1', vendors };
  } finally {
    await store.close();
  }
}

export function scanLines(document: ScanDocument): string[] {
  return document.vendors.flatMap((summary) => [scanLine(summary), ...(summary.unknownEvents > 0
    ? ['{vendor}: unknown events kept: {count}. Run aiplanaudit doctor to see their kinds and counts.'.replace('{vendor}', summary.vendor).replace('{count}', String(summary.unknownEvents))] : [])]);
}
