import { createHash } from 'node:crypto';
import { appendFile, cp, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import BetterSqlite3 from 'better-sqlite3';

// Builds synthetic Claude, Codex and Cursor homes of a heavy user's size and shape. Counts come from
// scripts/real-size-homes.json, per-line envelope sizes and records per session from scripts/real-shape-store.json.
// Every id, path, text and number is generated from the seed; the same arguments give the same bytes.
// `--repeat` appends the repeat scan's new Claude records to existing session files, as live sessions grow.
const args = process.argv.slice(2);
const repeat = args.includes('--repeat');
const [rootArgument, scaleArgument = '1'] = args.filter((value) => value !== '--repeat');
const scale = Number(scaleArgument);
if (!rootArgument || !Number.isFinite(scale) || scale <= 0 || scale > 1) {
  throw new Error('usage: node scripts/build-real-size-homes.mjs <root> [scale] [--repeat]');
}

const scriptFolder = path.dirname(fileURLToPath(import.meta.url));
const sizes = JSON.parse(await readFile(path.join(scriptFolder, 'real-size-homes.json'), 'utf8'));
const shape = JSON.parse(await readFile(path.join(scriptFolder, 'real-shape-store.json'), 'utf8'));
const engine = await import(pathToFileURL(path.resolve('packages', 'engine', 'dist', 'index.js')).href);
const root = path.resolve(rootArgument);
// The Cursor home sits where the reader looks for it when HOME, APPDATA and XDG_CONFIG_HOME are inside the root.
const cursorHome = process.platform === 'darwin' ? path.join(root, 'home', 'Library', 'Application Support', 'Cursor')
  : process.platform === 'win32' ? path.join(root, 'appdata', 'Cursor') : path.join(root, 'xdg-config', 'Cursor');
const homes = { claude: path.join(root, 'claude'), codex: path.join(root, 'codex'), cursor: cursorHome };
const BASE_MTIME = new Date('2026-03-06T00:00:00.000Z');
const REPEAT_MTIME = new Date('2026-03-07T00:00:00.000Z');
const start = Date.parse('2026-01-01T00:00:00.000Z');
const span = 64 * 86_400_000;

const scaled = (value) => value === 0 ? 0 : Math.max(1, Math.round(value * scale));
const hash = (value) => createHash('sha256').update(value).digest('hex');
const fixed = (prefix, index, length) => `${prefix}${index.toString(36).padStart(length - prefix.length, '0')}`;
const uuid = (kind, index) => {
  const hex = hash(`${sizes.seed}-${kind}-${index}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}
const random = generator(sizes.seed);
const between = (low, high) => low + Math.floor(random() * (high - low + 1));

const words = ['alpha', 'bravo', 'delta', 'echo', 'kilo', 'lima', 'oscar', 'romeo', 'sierra', 'tango', 'victor', 'zulu'];
const fillerSource = Array.from({ length: 200_000 }, () => words[Math.floor(random() * words.length)]).join(' ');
const filler = (length) => {
  const offset = Math.floor(random() * (fillerSource.length - length - 1));
  return fillerSource.slice(offset, offset + length);
};

// The same split as scripts/build-real-shape-store.mjs: most sessions at the median, 2% at the 99th percentile.
function sessionCounts(totalRecords, sessionCount, median, p99) {
  const counts = Array.from({ length: sessionCount }, () => median);
  const highCount = Math.max(1, Math.ceil(sessionCount * 0.02));
  for (let index = sessionCount - highCount; index < sessionCount; index += 1) counts[index] = p99;
  let remaining = totalRecords - counts.reduce((sum, value) => sum + value, 0);
  for (let index = 0; remaining < 0 && index < sessionCount - highCount; index += 1) {
    const take = Math.min(-remaining, counts[index] - 1);
    counts[index] -= take;
    remaining += take;
  }
  const firstUpper = Math.ceil(sessionCount / 2);
  let index = firstUpper;
  while (remaining > 0) {
    if (index >= sessionCount - highCount) index = firstUpper;
    const add = Math.min(remaining, Math.max(0, p99 - 1 - counts[index]));
    counts[index] += add;
    remaining -= add;
    index += 1;
    if (add === 0 && index === firstUpper) throw new Error('session distribution cannot hold the record count');
  }
  return counts;
}

// Envelope target lengths follow the provider's p50 and p99 in scripts/real-shape-store.json. The usage lines
// (Claude assistant, Codex token lines) are above the median by their fixed fields alone, so the other lines take
// a larger share of the low band (lowShare) to keep the median of all lines at p50.
function envelopeTarget(envelope, upper, lowShare) {
  const fraction = random();
  if (fraction < lowShare) return envelope.p50 - between(0, 24);
  if (fraction < 0.985) return envelope.p50 + Math.round((upper - envelope.p50) * (fraction - lowShare) / (0.985 - lowShare));
  if (fraction < 0.995) return envelope.p99;
  return between(envelope.p99, envelope.max);
}

const spread = (total, parts) => {
  const base = Math.floor(total / Math.max(1, parts));
  let remainder = total - base * parts;
  return Array.from({ length: parts }, () => base + (remainder-- > 0 ? 1 : 0));
};
const iso = (ms) => new Date(ms).toISOString();

async function writeLines(file, lines, mtime = BASE_MTIME) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${lines.join('\n')}\n`);
  await utimes(file, mtime, mtime);
}

// Claude: one session per record file, project folders as the real shape has them, the rest of the files hold
// no usage (as file-history and empty sessions do).
const claudeShape = shape.providers.claude;
const claudeFiles = scaled(sizes.claude.files);
const claudeRecords = scaled(sizes.claude.records);
const claudeRecordFiles = Math.min(claudeFiles, Math.round(claudeFiles * claudeShape.recordSourceFiles / claudeShape.rawSourceFiles));
const claudeRawLines = Math.round(claudeRecords * claudeShape.rawEvents / claudeShape.records);
const claudeRepeated = Math.floor(claudeRecords * sizes.claude.repeatedLinesPerRecord);
const claudeUnknown = scaled(sizes.claude.unknownEvents);
const claudeQuietLines = (claudeFiles - claudeRecordFiles) * 20;
const claudeOtherLines = claudeRawLines - claudeRecords - claudeRepeated - claudeUnknown - claudeQuietLines;
const claudePerSession = sessionCounts(claudeRecords, claudeRecordFiles, claudeShape.recordsPerSession.p50, claudeShape.recordsPerSession.p99);
const claudeProjects = claudeShape.projects;
const claudeUpper = 700;
const claudeTarget = () => envelopeTarget(claudeShape.envelope, claudeUpper, 0.61);

function claudeUserLine(context, target) {
  const event = {
    parentUuid: context.parent, isSidechain: false, userType: 'external', cwd: context.cwd, sessionId: context.sessionId,
    version: '2.1.325', gitBranch: 'synthetic', type: context.type, message: { role: 'user', content: [{ type: 'text', text: filler(between(64, 960)) }] },
    uuid: context.uuid, timestamp: iso(context.at),
  };
  return padClaude(event, target);
}

function claudeAssistantLine(context, target, recordIndex, repeatLine) {
  const event = {
    parentUuid: context.parent, isSidechain: false, userType: 'external', cwd: context.cwd, sessionId: context.sessionId,
    version: '2.1.325', gitBranch: 'synthetic',
    message: {
      id: fixed('msg_synthetic_', recordIndex, 32), type: 'message', role: 'assistant',
      model: ['claude-synthetic-a', 'claude-synthetic-b', 'claude-synthetic-c'][recordIndex % 3],
      content: [{ type: 'text', text: filler(between(32, 720)) }], stop_reason: null,
      usage: {
        input_tokens: 3 + recordIndex % 97, cache_creation_input_tokens: recordIndex % 1_009,
        cache_read_input_tokens: 1_000 + recordIndex % 40_009,
        cache_creation: { ephemeral_5m_input_tokens: recordIndex % 1_009, ephemeral_1h_input_tokens: 0 },
        output_tokens: 1 + recordIndex % 811 + (repeatLine ? 17 : 0), service_tier: 'standard',
      },
    },
    requestId: fixed('req_synthetic_', recordIndex, 28), type: 'assistant', uuid: context.uuid, timestamp: iso(context.at),
  };
  return padClaude(event, target);
}

function claudeUnknownLine(context, target) {
  return padClaude({
    type: 'synthetic-future-kind', uuid: context.uuid, sessionId: context.sessionId, version: '2.1.325',
    timestamp: iso(context.at), cwd: context.cwd, message: { role: 'system', content: [{ type: 'text', text: filler(between(32, 256)) }] },
  }, target);
}

// Lines without usage drop the optional cwd, then parentUuid, when their fixed fields alone exceed the target.
function padClaude(event, target) {
  let base = JSON.stringify(engine.projectEnvelope(event)).length;
  for (const optional of ['cwd', 'parentUuid']) {
    if (base <= target || event.type === 'assistant') break;
    delete event[optional];
    base = JSON.stringify(engine.projectEnvelope(event)).length;
  }
  const items = Math.max(0, Math.round((target - base) / 16));
  for (let index = 0; index < items; index += 1) event.message.content.push({ type: 'text' });
  return JSON.stringify(event);
}

let claudeLineCount = 0;
let claudeBytes = 0;
const claudeSessionFiles = [];
const otherPerSession = spread(claudeOtherLines, claudeRecordFiles);
const unknownPerSession = spread(claudeUnknown, claudeRecordFiles);
let recordIndex = 0;
let repeatedLeft = claudeRepeated;
let lineIndex = 0;
for (let file = 0; file < claudeFiles; file += 1) {
  const project = file % claudeProjects;
  const cwd = `/home/synthetic/work/project-${String(project).padStart(3, '0')}`;
  const sessionId = uuid('claude-conversation', file);
  const folder = path.join(homes.claude, 'projects', `-home-synthetic-work-project-${String(project).padStart(3, '0')}`);
  const target = path.join(folder, `${sessionId}.jsonl`);
  let at = start + Math.floor(file * span / claudeFiles);
  const lines = [];
  let parent = null;
  const next = (type) => {
    lineIndex += 1;
    at += between(500, 4_000);
    const context = { parent, cwd, sessionId, uuid: uuid('claude-line', lineIndex), at, type };
    parent = context.uuid;
    return context;
  };
  if (file < claudeRecordFiles) {
    const records = claudePerSession[file];
    const others = spread(otherPerSession[file], records);
    const unknown = spread(unknownPerSession[file], records);
    for (let index = 0; index < records; index += 1) {
      for (let other = 0; other < others[index]; other += 1) {
        lines.push(claudeUserLine(next(other % 3 === 2 ? 'attachment' : 'user'), claudeTarget()));
      }
      for (let other = 0; other < unknown[index]; other += 1) lines.push(claudeUnknownLine(next('unknown'), claudeTarget()));
      lines.push(claudeAssistantLine(next('assistant'), claudeTarget(), recordIndex, false));
      if (repeatedLeft > 0 && recordIndex % 3 === 0) {
        lines.push(claudeAssistantLine(next('assistant'), claudeTarget(), recordIndex, true));
        repeatedLeft -= 1;
      }
      recordIndex += 1;
    }
    claudeSessionFiles.push({ target, cwd, sessionId, lastAt: at, parent });
  } else {
    for (let index = 0; index < 20; index += 1) lines.push(claudeUserLine(next('user'), claudeTarget()));
  }
  claudeLineCount += lines.length;
  await writeLines(target, lines);
  claudeBytes += (await stat(target)).size;
}

// Codex: one session per rollout file, a session index, and a logs_2.sqlite of the real size so the copy runs.
const codexShape = shape.providers.codex;
const codexFiles = scaled(sizes.codex.files);
const codexRecords = scaled(sizes.codex.records);
const codexRecordFiles = Math.min(codexFiles, Math.round(codexFiles * codexShape.recordSourceFiles / codexShape.rawSourceFiles));
const codexRawLines = Math.round(codexRecords * codexShape.rawEvents / codexShape.records);
const codexPerSession = sessionCounts(codexRecords, codexRecordFiles, codexShape.recordsPerSession.p50, codexShape.recordsPerSession.p99);
const codexQuietLines = (codexFiles - codexRecordFiles) * 4;
const codexExtra = codexRawLines - codexRecords * 6 - codexRecordFiles * 3 - codexQuietLines;
const codexExtraPerSession = spread(Math.max(0, codexExtra), codexRecordFiles);
const codexUpper = codexShape.envelope.p50 + Math.round((codexShape.envelope.p99 - codexShape.envelope.p50) * 0.62);
const accountId = `account-${hash(`${sizes.seed}-account`).slice(0, 24)}`;

function padCodex(event, target) {
  const base = JSON.stringify(engine.projectCodexEnvelope(event)).length;
  const room = target - base;
  if (room > 0) event.payload.turn_id = `${event.payload.turn_id ?? ''}${'t'.repeat(room)}`;
  return JSON.stringify(event);
}

let codexLineCount = 0;
let codexBytes = 0;
let codexResponse = 0;
const indexLines = [];
for (let file = 0; file < codexFiles; file += 1) {
  const sessionId = uuid('codex-session', file);
  let at = start + Math.floor(file * span / codexFiles);
  const day = new Date(at).toISOString().slice(0, 10).split('-');
  const target = path.join(homes.codex, 'sessions', day[0], day[1], day[2],
    `rollout-${new Date(at).toISOString().slice(0, 19).replaceAll(':', '-')}-${sessionId}.jsonl`);
  const cwd = `/home/synthetic/code/repo-${String(file % codexShape.projects).padStart(3, '0')}`;
  const lines = [];
  const tick = () => { at += between(400, 3_000); return iso(at); };
  const line = (type, payload) => padCodex({ timestamp: tick(), type, payload }, envelopeTarget(codexShape.envelope, codexUpper, 0.65));
  lines.push(line('session_meta', {
    id: sessionId, session_id: sessionId, timestamp: iso(at), cwd, originator: 'codex_cli_rs', cli_version: '0.166.0',
    source: 'cli', creator_account_id: accountId, base_instructions: { text: filler(between(200, 600)) },
  }));
  indexLines.push(JSON.stringify({ id: sessionId, thread_name: `synthetic session ${file}`, updated_at: iso(at) }));
  if (file < codexRecordFiles) {
    lines.push(line('turn_context', { turn_id: `turn-${file}-0`, cwd, model: 'gpt-synthetic-1' }));
    lines.push(line('event_msg', { type: 'thread_settings_applied', thread_id: sessionId, thread_settings: { model: 'gpt-synthetic-1', service_tier: file % 9 === 0 ? 'priority' : 'standard' } }));
    const extra = spread(codexExtraPerSession[file], codexPerSession[file]);
    let total = 0;
    for (let index = 0; index < codexPerSession[file]; index += 1) {
      const turn = `turn-${file}-${index}`;
      lines.push(line('response_item', { type: 'message', role: 'user', turn_id: turn, content: [{ type: 'input_text', text: filler(between(64, 900)) }] }));
      lines.push(line('response_item', { type: 'reasoning', turn_id: turn, summary: [{ type: 'summary_text', text: filler(between(32, 400)) }], encrypted_content: filler(between(64, 600)) }));
      lines.push(line('response_item', { type: 'function_call', turn_id: turn, name: 'shell', arguments: filler(between(32, 300)), call_id: fixed('call_', codexResponse, 24) }));
      lines.push(line('response_item', { type: 'function_call_output', turn_id: turn, call_id: fixed('call_', codexResponse, 24), output: filler(between(64, 1_200)) }));
      for (let other = 0; other < extra[index]; other += 1) {
        lines.push(line('response_item', { type: 'message', role: 'assistant', turn_id: turn, content: [{ type: 'output_text', text: filler(between(32, 700)) }] }));
      }
      const usage = { input_tokens: 2_000 + codexResponse % 9_001, cached_input_tokens: 1_000 + codexResponse % 997,
        cache_write_input_tokens: 0, output_tokens: 20 + codexResponse % 701, reasoning_output_tokens: codexResponse % 19, total_tokens: 0 };
      usage.total_tokens = usage.input_tokens + usage.output_tokens;
      total += usage.total_tokens;
      lines.push(line('event_msg', {
        type: 'token_count', turn_id: turn,
        info: { total_token_usage: { ...usage, total_tokens: total }, last_token_usage: usage },
        ...(index % 2 === 0 ? { rate_limits: {
          primary: { used_percent: (codexResponse % 100), window_minutes: 300, resets_at: Math.floor(at / 1000) + 3_600 },
          secondary: { used_percent: (codexResponse % 50), window_minutes: 10_080, resets_at: Math.floor(at / 1000) + 86_400 },
        } } : {}),
      }));
      lines.push(line('token_usage_record', { thread_id: sessionId, turn_id: turn, session_id: sessionId, root_turn_id: turn,
        response_id: fixed('resp_synthetic_', codexResponse, 36), usage }));
      codexResponse += 1;
    }
  } else {
    for (let index = 0; index < 3; index += 1) {
      lines.push(line('response_item', { type: 'message', role: 'user', turn_id: `turn-${file}-${index}`, content: [{ type: 'input_text', text: filler(between(64, 400)) }] }));
    }
  }
  codexLineCount += lines.length;
  await writeLines(target, lines);
  codexBytes += (await stat(target)).size;
}
await writeLines(path.join(homes.codex, 'session_index.jsonl'), indexLines);

const logsFile = path.join(homes.codex, 'logs_2.sqlite');
const logsTarget = Math.round(sizes.codex.logsBytes * scale / 4096) * 4096;
const logs = new BetterSqlite3(logsFile);
try {
  logs.pragma('page_size = 4096');
  logs.pragma('journal_mode = DELETE');
  logs.exec('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, target TEXT, message TEXT, thread_id TEXT, service_tier TEXT)');
  logs.exec('DELETE FROM logs');
  const insert = logs.prepare('INSERT INTO logs (ts, level, target, message, thread_id, service_tier) VALUES (?, ?, ?, ?, ?, ?)');
  const pageCount = () => Number(logs.pragma('page_count', { simple: true }));
  let row = 0;
  while (pageCount() * 4096 < logsTarget) {
    logs.transaction(() => {
      for (let index = 0; index < 50; index += 1, row += 1) {
        const file = row % codexFiles;
        insert.run(start + row * 1_000, 'INFO', 'codex_synthetic', filler(between(80, 360)), uuid('codex-session', file),
          file % 9 === 0 ? 'priority' : null);
      }
    })();
  }
} finally {
  logs.close();
}
await utimes(logsFile, BASE_MTIME, BASE_MTIME);

// Cursor: the repository's 3.30.14 home (7 records), grown with window logs that carry no usage to the real file count.
const cursorFixture = path.join(scriptFolder, '..', 'packages', 'engine', 'src', 'readers', 'cursor', 'fixtures', '3.30.14', 'home');
await cp(cursorFixture, homes.cursor, { recursive: true });
const cursorFixtureLogs = 4;
for (let index = 0; index < sizes.cursor.files - cursorFixtureLogs; index += 1) {
  const window = path.join(homes.cursor, 'logs', '20261111T080000', `window${index + 2}_wb0`, 'exthost', 'anysphere.cursor-always-local');
  await writeLines(path.join(window, `synthetic-quiet-${index}.log`), [
    `2026-11-11 08:0${index % 10}:00.000 [info] {"level":"debug","key":"synthetic.no-usage","message":"Synthetic non-usage event","metadata":{"action":"syntheticrun"}}`,
    'Synthetic plain text line with no JSON',
  ]);
}

// The repeat scan's growth is appended last, so every file before it is the same bytes with or without it.
let repeatRecords = 0;
if (repeat) {
  const perFile = spread(sizes.repeat.claudeRecords, sizes.repeat.claudeFiles);
  for (let index = 0; index < perFile.length; index += 1) {
    const session = claudeSessionFiles[claudeSessionFiles.length - 1 - index];
    const lines = [];
    let { lastAt: at, parent } = session;
    for (let added = 0; added < perFile[index]; added += 1) {
      for (const type of ['user', 'assistant']) {
        lineIndex += 1;
        at += between(500, 4_000);
        const context = { parent, cwd: session.cwd, sessionId: session.sessionId, uuid: uuid('claude-repeat-line', lineIndex), at, type };
        parent = context.uuid;
        lines.push(type === 'user'
          ? claudeUserLine(context, claudeTarget())
          : claudeAssistantLine(context, claudeTarget(), recordIndex + repeatRecords, false));
      }
      repeatRecords += 1;
    }
    await appendFile(session.target, `${lines.join('\n')}\n`);
    await utimes(session.target, REPEAT_MTIME, REPEAT_MTIME);
    claudeLineCount += lines.length;
  }
}

process.stdout.write(`${JSON.stringify({
  root, scale, repeat,
  claude: { files: claudeFiles, recordFiles: claudeRecordFiles, records: claudeRecords + repeatRecords, repeatRecords,
    lines: claudeLineCount, unknownEvents: claudeUnknown, bytes: claudeBytes },
  codex: { files: codexFiles, recordFiles: codexRecordFiles, records: codexResponse, lines: codexLineCount, bytes: codexBytes,
    logsBytes: (await stat(logsFile)).size },
  cursor: { files: sizes.cursor.files, records: sizes.cursor.records },
  homes,
})}\n`);
