import assert from 'node:assert/strict';
import test from 'node:test';
import type { Store } from '../../../engine/src/store/index.js';
import * as scanVerb from './scan.js';

test('scan builds its existing id set without reading full records', () => {
  const store = { recordIds: () => ['one', 'two'], records: () => { throw new Error('full records read'); } } as unknown as Store;
  const read = (scanVerb as unknown as { existingRecordIds?: (store: Store) => ReadonlySet<string> }).existingRecordIds;
  assert.equal(typeof read, 'function');
  assert.deepEqual([...(read?.(store) ?? [])], ['one', 'two']);
});

test('scan line reads a count of one in the singular', () => {
  const summary = (count: number) => ({ vendor: 'claude' as const, filesSeen: count, filesSkipped: count, recordsAdded: count,
    recordsUpdated: count, unknownEvents: count, unknownByKind: {}, unparsedLines: 0, cursorsAdvanced: count, filesReRead: 0,
    versions: [] });
  assert.equal(scanVerb.scanLine(summary(1)),
    'claude: 1 file seen, 1 record added, 1 record updated, 1 unknown event, 1 cursor advanced, 1 file skipped');
  assert.equal(scanVerb.scanLine(summary(2)),
    'claude: 2 files seen, 2 records added, 2 records updated, 2 unknown events, 2 cursors advanced, 2 files skipped');
  assert.equal(scanVerb.scanLine({ ...summary(0), filesSkipped: 0 }),
    'claude: 0 files seen, 0 records added, 0 records updated, 0 unknown events, 0 cursors advanced');
});

test('cursor scan line adds the coverage sentences after a separator only when there are some', () => {
  const summary = { vendor: 'cursor' as const, filesSeen: 0, filesSkipped: 0, recordsAdded: 0, recordsUpdated: 0, unknownEvents: 0,
    unknownByKind: {}, unparsedLines: 0, cursorsAdvanced: 0, filesReRead: 0, versions: [], readableHomes: 0, earliestLogDate: null,
    earliestConversationDate: null, ambiguousTimes: 0, conversations: 0, conversationsWithoutTokens: 0, joinedRecords: 0,
    recordsSeenForJoin: 0, joinRate: 0, equalityMatches: 0, failedCopies: 0 };
  assert.equal(scanVerb.scanLine(summary),
    'cursor: 0 files seen, 0 records added, 0 records updated, 0 unknown events, 0 cursors advanced, earliest log date none, join rate 0/0, 0 equality matches, 0 conversations with no tokens');
  assert.equal(scanVerb.scanLine({ ...summary, filesSeen: 1, recordsAdded: 5, earliestLogDate: '2026-11-02',
    earliestConversationDate: '2026-11-01', conversations: 3, conversationsWithoutTokens: 2, joinedRecords: 5, recordsSeenForJoin: 7,
    joinRate: 5 / 7, equalityMatches: 1 }),
    'cursor: 1 file seen, 5 records added, 0 records updated, 0 unknown events, 0 cursors advanced, earliest log date 2026-11-02, join rate 5/7, 1 equality match, 2 conversations with no tokens; Cursor data held from 2026-11-01 on this machine; Cursor token counts come from its local log and are not billed figures; Cursor local logs start at 2026-11-02. Earlier conversations are held');
});
