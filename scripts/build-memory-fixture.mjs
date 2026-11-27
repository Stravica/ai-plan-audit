import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const [outputArgument, sizeArgument] = process.argv.slice(2);
const records = Number(sizeArgument);
if (!outputArgument || !Number.isSafeInteger(records) || records < 2) {
  throw new Error('usage: node scripts/build-memory-fixture.mjs <store-folder> <records>');
}

const build = spawnSync(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);

const FULL_RECORDS = 157_028;
const FULL_SESSIONS = 3_650;
const start = Date.parse('2026-09-28T00:00:00.000Z');
const span = 28 * 86_400_000;
const sessionCount = Math.max(2, Math.round(records * FULL_SESSIONS / FULL_RECORDS));
const claudeRecords = Math.floor(records / 2);
const codexRecords = records - claudeRecords;
const claudeSessions = Math.floor(sessionCount / 2);
const codexSessions = sessionCount - claudeSessions;
const timestamp = (index) => new Date(start + Math.floor(index * span / records)).toISOString();

async function writeLine(stream, value) {
  if (!stream.write(`${JSON.stringify(value)}\n`)) await once(stream, 'drain');
}

async function writeClaudeHome(root) {
  const file = path.join(root, 'projects', 'synthetic', 'memory.jsonl');
  await mkdir(path.dirname(file), { recursive: true });
  const stream = createWriteStream(file, { encoding: 'utf8' });
  try {
    // Synthetic Claude Code 2.1.325 transcript shape.
    await writeLine(stream, { type: 'system', subtype: 'synthetic-fixture-header', version: '2.1.325',
      timestamp: timestamp(0), sessionId: 'claude-memory-0' });
    let written = 0;
    for (let session = 0; session < claudeSessions; session += 1) {
      const remainingRecords = claudeRecords - written;
      const remainingSessions = claudeSessions - session;
      const inSession = Math.ceil(remainingRecords / remainingSessions);
      for (let item = 0; item < inSession; item += 1) {
        const index = written;
        await writeLine(stream, {
          type: 'assistant', sessionId: `claude-memory-${session}`, timestamp: timestamp(index), version: '2.1.325',
          cwd: '/synthetic/memory-project', requestId: `synthetic-request-${index}`,
          message: { id: `synthetic-message-${index}`, role: 'assistant', model: 'claude-sonnet-4-5',
            usage: { input_tokens: 10 + index % 17, output_tokens: 2 + index % 5,
              cache_read_input_tokens: index % 7, cache_creation_input_tokens: index % 3 } },
        });
        written += 1;
      }
    }
  } finally {
    stream.end();
    await once(stream, 'finish');
  }
}

async function writeCodexHome(root) {
  const file = path.join(root, 'sessions', '2026', '09', '28', 'rollout-memory.jsonl');
  await mkdir(path.dirname(file), { recursive: true });
  const stream = createWriteStream(file, { encoding: 'utf8' });
  try {
    // Synthetic Codex 0.166.0 rollout shape.
    let written = 0;
    for (let session = 0; session < codexSessions; session += 1) {
      const at = timestamp(claudeRecords + written);
      await writeLine(stream, { timestamp: at, type: 'session_meta', payload: {
        session_id: `codex-memory-${session}`, cwd: '/synthetic/memory-project', cli_version: '0.166.0',
        creator_account_id: 'synthetic-memory-account',
      } });
      await writeLine(stream, { timestamp: at, type: 'turn_context', payload: { model: 'gpt-5' } });
      const remainingRecords = codexRecords - written;
      const remainingSessions = codexSessions - session;
      const inSession = Math.ceil(remainingRecords / remainingSessions);
      for (let item = 0; item < inSession; item += 1) {
        const index = written;
        await writeLine(stream, { timestamp: timestamp(claudeRecords + index), type: 'token_usage_record', payload: {
          response_id: `synthetic-response-${index}`, model: 'gpt-5', usage: {
            input_tokens: 12 + index % 19, cached_input_tokens: index % 5,
            output_tokens: 3 + index % 7, reasoning_output_tokens: index % 2,
          },
        } });
        written += 1;
      }
    }
  } finally {
    stream.end();
    await once(stream, 'finish');
  }
}

const temporary = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'aiplanaudit-memory-fixture-'));
try {
  const claudeHome = path.join(temporary, 'claude');
  const codexHome = path.join(temporary, 'codex');
  await Promise.all([writeClaudeHome(claudeHome), writeCodexHome(codexHome)]);
  const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href);
  const store = await engine.openStore({ storeOverride: path.resolve(outputArgument) });
  let claudeSummary;
  let codexSummary;
  try {
    await store.transaction(async () => {
      claudeSummary = await engine.scanClaude(store, {
        HOME: temporary, USERPROFILE: temporary, CLAUDE_CONFIG_DIR: claudeHome,
      }, new Set());
      codexSummary = await engine.scanCodex(store, {
        HOME: temporary, USERPROFILE: temporary, CODEX_HOME: codexHome,
      }, new Set(store.recordIds()));
    });
    const actual = Number(store.database.get('SELECT COUNT(*) AS count FROM records')?.count ?? 0);
    const actualSessions = Number(store.database.get("SELECT COUNT(DISTINCT vendor || ':' || sessionId) AS count FROM records")?.count ?? 0);
    if (actual !== records) throw new Error(`memory fixture wrote ${actual} records, expected ${records}`);
    if (actualSessions !== sessionCount) throw new Error(`memory fixture wrote ${actualSessions} sessions, expected ${sessionCount}`);
  } finally { await store.close(); }
  process.stdout.write(`${JSON.stringify({ records, sessions: sessionCount,
    claudeRecords: claudeSummary?.recordsAdded ?? 0, codexRecords: codexSummary?.recordsAdded ?? 0 })}\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
