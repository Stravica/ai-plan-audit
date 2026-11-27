import assert from 'node:assert/strict';
import test from 'node:test';
import type { Store } from '../../../engine/src/store/index.js';
import * as sourcesVerb from './sources.js';

test('sources reads distinct versions without loading raw event rows', () => {
  const store = { rawEventVersions: () => [
    { vendor: 'claude', sniffedVersion: '2.1.1' }, { vendor: 'codex', sniffedVersion: '0.1.0' },
  ], rawEvents: () => { throw new Error('raw events read'); } } as unknown as Store;
  const read = (sourcesVerb as unknown as {
    sourceVersions?: (store: Store) => Map<string, Set<string>>;
  }).sourceVersions;
  assert.equal(typeof read, 'function');
  assert.deepEqual([...(read?.(store).get('claude') ?? [])], ['2.1.1']);
});
