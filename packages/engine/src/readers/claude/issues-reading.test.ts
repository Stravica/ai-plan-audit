// Issues 51 and 52 of the numbered list, at the Claude reader: working files in a session's own folder are not
// transcripts, and the kinds a current Claude Code writes without usage are known.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { minute } from '../codex/fixtures/growth.js';
import { openStore } from '../../store/index.js';
import { withTempFolder } from '../../test-helpers.js';
import { scanClaude, type ScanSummary } from './read.js';

const transcript = (name: string): string => `${JSON.stringify({ type: 'assistant', uuid: `uuid-${name}`, sessionId: `session-${name}`, requestId: `request-${name}`, timestamp: minute(1),
  version: '2.1.355', message: { id: name, role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 10, output_tokens: 5 } } })}\n`;

async function scanned(files: Record<string, string>): Promise<{ summary: ScanSummary; read: string[]; events: number }> {
  let found: { summary: ScanSummary; read: string[]; events: number } | undefined;
  await withTempFolder(async (root) => {
    const home = path.join(root, 'claude');
    for (const [name, text] of Object.entries(files)) {
      const target = path.join(home, 'projects', ...name.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
    }
    const store = await openStore({ storeOverride: path.join(root, 'store') });
    try {
      const summary = await scanClaude(store, { HOME: root, CLAUDE_CONFIG_DIR: home });
      found = { summary, read: store.records().map((row) => row.id.split(':')[1] ?? '').sort(), events: store.rawEvents().length };
    } finally { await store.close(); }
  });
  return found!;
}

test('IS51: files in the scratchpad and tool-results folders of a session are not read, and every other file is', async () => {
  const places: Record<string, string> = {
    'project-one/session-a.jsonl': 'session',
    'project-one/session-a/subagents/agent-1.jsonl': 'subagent',
    'project-one/session-a/another-folder/deep/file.jsonl': 'other-folder',
    'project-one/session-a/scratchpad/copy.jsonl': 'NOT-scratchpad',
    'project-one/session-a/scratchpad/deep/copy.jsonl': 'NOT-scratchpad-deep',
    'project-one/session-a/tool-results/result.jsonl': 'NOT-tool-results',
    'scratchpad/session-b.jsonl': 'project-named-scratchpad',
    'scratchpad/session-b/subagents/agent-2.jsonl': 'subagent-of-that-project',
    'tool-results/session-c.jsonl': 'project-named-tool-results',
    'project-two/scratchpad/file.jsonl': 'folder-of-a-project',
  };
  const { read, events } = await scanned(Object.fromEntries(Object.entries(places).map(([place, name]) => [place, transcript(name)])));
  const wanted = Object.values(places).filter((name) => !name.startsWith('NOT-')).sort();
  assert.deepEqual(read, wanted);
  assert.equal(events, wanted.length, 'an event of a working file was stored');
});

test('IS52: the kinds a current Claude Code writes without usage are known, and any other is not', async () => {
  const kinds = ['data-flow-records', 'api-request-route', 'call-started', 'derived-from', 'custom-title', 'agent-name', 'launched', 'started', 'result', 'failed'];
  const lines = [...kinds, 'made-up-kind', 'made-up-kind'].map((type, index) => `${JSON.stringify({ type, uuid: `uuid-${index}`, sessionId: 'session-kinds', timestamp: minute(index), version: '2.1.355' })}\n`);
  const { summary, events } = await scanned({ 'project-one/session-kinds.jsonl': lines.join('') });
  assert.deepEqual(summary.unknownByKind, { 'made-up-kind': 2 });
  assert.equal(events, lines.length);
});
