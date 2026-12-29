// Synthetic Codex session files for running totals that more than one file holds, or that come back: a fork of the last
// turns, two sub-agents of one session, a session that an older Codex went on with, a total after a restart, a compaction
// before a fork, and a response line whose time is none. Beside them, the stores that 0.1.0 and 0.2.0 left for two of
// them, written as data; nothing here calls the reader. Every session, response and folder is made up.
import { hashValue, type Store } from '../../../store/index.js';
import { PARENT } from './forks.js';
import { figures, lineOffsets, minute, plantWrongStore, responseId, sessionMeta, tokenCount, totalId, turnContext, usageRecord,
  type Figures, type LoggedLine, type StoredRow, type WrongFile } from './growth.js';

const cwd = '/synthetic/project-copies';
const model = 'gpt-6-sol';
const version = '0.153.4';

// Response n: 1,000 + 10n tokens in, 100n of them from the cache, and 50 + n out, so 1,050 + 11n tokens.
export const use = (index: number): Figures => figures(1000 + 10 * index, 100 * index, 0, 50 + index, 0);
// The running total after the responses named.
export const sum = (...indexes: number[]): Figures => {
  const of = (name: 'input_tokens' | 'cached_input_tokens' | 'output_tokens'): number => indexes.reduce((all, index) => all + use(index)[name], 0);
  return figures(of('input_tokens'), of('cached_input_tokens'), 0, of('output_tokens'), 0);
};
const zero = figures(0, 0, 0, 0, 0);

// The lines of one file, a minute apart: line n stands at 10:00 and `from` + n minutes. A copy gets new times so, as Codex
// gives it, and a time that is none stays as it is.
const NO_TIME = 'no time';
const file = (from: number, ...parts: Array<LoggedLine | LoggedLine[]>): LoggedLine[] => parts.flat().map((line, index) =>
  line.event.timestamp === NO_TIME ? line
    : { event: { ...line.event, timestamp: minute(from + index) }, stored: { ...line.stored, timestamp: minute(from + index) } });

const session = (id: string): LoggedLine => sessionMeta(0, { session: id, cwd, version });
// A thread with an id of its own inside a session: a sub-agent, and where it is a fork, the thread it was forked from.
const thread = (own: string, id: string, forkedFrom?: string): LoggedLine => {
  const { event, stored } = sessionMeta(0, { session: id, cwd, version, ...(forkedFrom ? { forkedFrom } : {}) });
  return { event: { ...event, payload: { ...event.payload as object, id: own } }, stored };
};
const turnLine = turnContext(0, model, cwd);
const total = (running: Figures, last: Figures): LoggedLine => tokenCount(0, { total: running, last });
const response = (id: string, index: number): LoggedLine => usageRecord(0, id, use(index));
const damaged = (id: string, index: number): LoggedLine => {
  const { event, stored } = response(id, index);
  return { event: { ...event, timestamp: NO_TIME }, stored: { ...stored, timestamp: NO_TIME } };
};
// One turn as an older Codex logs it, with its total alone, and one with its response and then its total.
const olderTurn = (running: Figures, index: number): LoggedLine[] => [turnLine, total(running, use(index))];
const newerTurn = (id: string, running: Figures, index: number): LoggedLine[] => [turnLine, response(id, index), total(running, use(index))];
const withoutResponses = (lines: LoggedLine[]): LoggedLine[] => lines.filter((line) => line.event.type !== 'token_usage_record');

export type Files = Record<string, LoggedLine[]>;

// ------------------------------------------------------------------------------------- A response line without a valid time

// 0 session, 1 turn, 2 response 1, 3 total, 4 turn, 5 the damaged response 2, 6 its total, 7 turn, 8 response 3, 9 total.
export const damagedLater: Files = { alone: file(0, session(PARENT), newerTurn('response-1', sum(1), 1),
  turnLine, damaged('response-2', 2), total(sum(1, 2), use(2)), newerTurn('response-3', sum(1, 2, 3), 3)) };
// The same with the total of response 2 on line 5, before its damaged response.
export const damagedAfterItsTotal: Files = { alone: file(0, session(PARENT), newerTurn('response-1', sum(1), 1),
  turnLine, total(sum(1, 2), use(2)), damaged('response-2', 2), newerTurn('response-3', sum(1, 2, 3), 3)) };
// 0 session, 1 turn, 2 total 1, 3 the damaged response 1, 4 turn, 5 total 2, 6 response 2.
export const damagedFirstTotalFirst: Files = { alone: file(0, session(PARENT), turnLine, total(sum(1), use(1)), damaged('response-1', 1),
  turnLine, total(sum(1, 2), use(2)), response('response-2', 2)) };
// 0 session, 1 turn, 2 the damaged response 1, 3 its total, 4 turn, 5 response 2, 6 total.
export const damagedFirst: Files = { alone: file(0, session(PARENT), turnLine, damaged('response-1', 1), total(sum(1), use(1)),
  newerTurn('response-2', sum(1, 2), 2)) };

const fork = (parent: LoggedLine[], own: number, running: Figures): LoggedLine[] =>
  file(20, thread('thread-child', PARENT, PARENT), withoutResponses(parent), newerTurn('response-child', running, own));

// The first of these beside its fork: 0 and 1 session lines, 2 turn, 3 total 1, 4 turn, 5 total 2, 6 turn, 7 total 3,
// 8 turn, 9 the fork's own response, 10 its total.
export const damagedForked: Files = { parent: damagedLater.alone!, child: fork(damagedLater.alone!, 4, sum(1, 2, 3, 4)) };

// ------------------------------------------------------------------------------------------------------ Whose total it is

// A session, a person's fork of it, and a sub-agent of that fork which copied the last two turns alone. The person's fork
// holds two session lines, and the sub-agent's file its own alone.
// origin: 0 session, 1 turn, 2 response 1, 3 total, 4 turn, 5 response 2, 6 total.
// person: 0 its session, 1 to 7 the origin's lines, 8 turn, 9 response 3, 10 total, 11 turn, 12 response 4, 13 total.
// agent: 0 its thread, 1 turn, 2 total 3, 3 turn, 4 total 4, 5 turn, 6 its own response, 7 total.
export const lastTurnsOfPersonFork: Files = (() => {
  const origin = file(0, session('session-origin'), newerTurn('response-1', sum(1), 1), newerTurn('response-2', sum(1, 2), 2));
  const later = [...newerTurn('response-3', sum(1, 2, 3), 3), ...newerTurn('response-4', sum(1, 2, 3, 4), 4)];
  return { origin, person: file(20, thread('session-person', 'session-person', 'session-origin'), origin, later),
    agent: file(40, thread('thread-agent', 'session-person', 'session-person'), withoutResponses(later), newerTurn('response-agent', sum(1, 2, 3, 4, 5), 5)) };
})();

// Neither file has a session line. one: 0 turn, 1 a total of response 1's figures. other: 0 turn, 1 a total of response
// 2's figures, 2 turn, 3 a response with response 1's figures, 4 its total.
export const withoutSessionLine: Files = {
  one: file(0, olderTurn(sum(1), 1)),
  other: file(20, olderTurn(sum(2), 2), newerTurn('response-other', sum(1), 1)),
};

// Two sub-agents of one session whose first responses have equal figures.
// before: 0 thread, 1 turn, 2 total 1, 3 turn, 4 total 2. after: 0 thread, 1 turn, 2 response, 3 total, 4 turn, 5 response, 6 total.
export const twoAgents: Files = {
  before: file(0, thread('thread-before', PARENT), olderTurn(sum(1), 1), olderTurn(sum(1, 2), 2)),
  after: file(20, thread('thread-after', PARENT), newerTurn('response-after-1', sum(1), 1), newerTurn('response-after-2', sum(1, 3), 3)),
};

// root: 0 session, 1 turn, 2 total 1, 3 turn, 4 total 2, 5 turn, 6 response 3, 7 total.
const continuedRoot = file(0, session(PARENT), olderTurn(sum(1), 1), olderTurn(sum(1, 2), 2), newerTurn('response-3', sum(1, 2, 3), 3));
// agent: 0 thread, 1 turn, 2 its response, 3 its total, whose figures are the root's first total.
export const agentLikeFirstTotal: Files = { root: continuedRoot, agent: file(20, thread('thread-agent', PARENT), newerTurn('response-agent', sum(1), 1)) };
// The same with one response as large as the root's first two, so its total is the root's second.
export const agentLikeSecondTotal: Files = { root: continuedRoot,
  agent: file(20, thread('thread-agent', PARENT), turnLine, usageRecord(0, 'response-agent', sum(1, 2)), total(sum(1, 2), sum(1, 2))) };

// --------------------------------------------------------------------------------------------- Whether a response stands for it

// An older Codex, a newer one, and the older again. 0 session, 1 turn, 2 total 1, 3 turn, 4 response 2, 5 total, 6 turn,
// 7 total 3, 8 turn, 9 total 4.
const olderAgain = file(0, session(PARENT), olderTurn(sum(1), 1), newerTurn('response-2', sum(1, 2), 2), olderTurn(sum(1, 2, 3), 3), olderTurn(sum(1, 2, 3, 4), 4));
export const olderAgainAlone: Files = { alone: olderAgain };
// child: 0 and 1 session lines, 2 turn, 3 total 1, 4 turn, 5 total 2, 6 turn, 7 total 3, 8 turn, 9 total 4, 10 turn,
// 11 its own response, 12 total.
export const olderAgainForked: Files = { parent: olderAgain, child: fork(olderAgain, 5, sum(1, 2, 3, 4, 5)) };

// The totals start again after total 2, and responses 3 and 4 have the figures of 1 and 2. 0 session, 1 turn, 2 total 1,
// 3 turn, 4 response 2, 5 total, 6 turn, 7 response 3, 8 total 1 again, 9 turn, 10 response 4, 11 total 2 again.
const restarted = file(0, session(PARENT), olderTurn(sum(1), 1), newerTurn('response-2', sum(1, 2), 2), newerTurn('response-3', sum(1), 1), newerTurn('response-4', sum(1, 2), 2));
// child: 0 and 1 session lines, 2 turn, 3 total 1, 4 turn, 5 total 2, 6 turn, 7 total 1 again, 8 turn, 9 total 2 again,
// 10 turn, 11 its own response, 12 total.
export const restartedForked: Files = { parent: restarted, child: fork(restarted, 5, sum(1, 2, 5)) };

// A person's fork that begins after such a restart, with the responses copied.
export const copyAfterRestart: Files = (() => {
  const later = [...newerTurn('response-3', sum(1), 1), ...newerTurn('response-4', sum(1, 2), 2)];
  return { parent: file(0, session(PARENT), olderTurn(sum(1), 1), olderTurn(sum(1, 2), 2), later),
    person: file(20, thread('session-person', 'session-person', PARENT), session(PARENT), later) };
})();

// -------------------------------------------------------------------------------------------------------- The rows that stay

// parent: 0 session, 1 turn, 2 total 1, 3 turn, 4 total 2, 5 total 2 again from a compaction, with zero last-turn figures,
// 6 turn, 7 response 3, 8 total. child, a fork of the last turns: 0 thread, 1 the compaction's total, 2 turn, 3 total 3,
// 4 turn, 5 its own response, 6 total.
export const compactedForked: Files = (() => {
  const compaction = total(sum(1, 2), zero);
  return { parent: file(0, session(PARENT), olderTurn(sum(1), 1), olderTurn(sum(1, 2), 2), compaction, newerTurn('response-3', sum(1, 2, 3), 3)),
    child: file(20, thread('thread-child', PARENT, PARENT), compaction, turnLine, total(sum(1, 2, 3), use(3)), newerTurn('response-child', sum(1, 2, 3, 4), 4)) };
})();

// parent: 0 session, 1 turn, 2 total 1, 3 turn, 4 total 2, 5 turn, 6 response 3, 7 total, 8 turn, 9 response 4, 10 total.
// child, a fork of all of it: 0 and 1 session lines, 2 turn, 3 total 1, 4 turn, 5 total 2, 6 turn, 7 total 3, 8 turn,
// 9 total 4, 10 turn, 11 its own response, 12 total.
export const continuedForked: Files = (() => {
  const parent = file(0, continuedRoot, newerTurn('response-4', sum(1, 2, 3, 4), 4));
  return { parent, child: fork(parent, 5, sum(1, 2, 3, 4, 5)) };
})();

// ---------------------------------------------------------------------------------- The stores that 0.1.0 and 0.2.0 left

const row = (line: number, id: string, tokens: Figures, parent?: string): StoredRow => ({ line, id, tokens, session: PARENT, cwd, model, ...(parent ? { parent } : {}) });
const answered = (line: number, id: string, index: number, parent?: string): StoredRow => row(line, responseId(id), use(index), parent);
const counted = (line: number, upTo: number[], tokens: Figures, parent?: string): StoredRow => row(line, totalId(PARENT, sum(...upTo)), tokens, parent);
const withoutModel = ({ model: _, ...rest }: StoredRow): StoredRow => rest;

// By file, the rows of the store and the lines that said they became a record, where a later file took the row over.
interface Left { rows: Record<string, StoredRow[]>; taken: Record<string, number[]> }
export interface LeftStore { files: Files; by010: Left; by020: Left }

// Read in one scan, the parent first. 0.2.0 let the fork's later line of a total take the row, with its time and its
// figures, and counted the parent's totals again; 0.1.0 left out each total before a file's first response.
export const leftForCompacted: LeftStore = { files: compactedForked,
  by010: { rows: { parent: [answered(7, 'response-3', 3)], child: [answered(5, 'response-child', 4, PARENT)] }, taken: {} },
  by020: { rows: { parent: [counted(2, [1], use(1)), answered(7, 'response-3', 3)],
    // No turn line stands before the fork's first total, so its row names no model.
    child: [withoutModel(counted(1, [1, 2], zero, PARENT)), counted(3, [1, 2, 3], use(3), PARENT), answered(5, 'response-child', 4, PARENT)] }, taken: { parent: [4] } } };
export const leftForContinuedFork: LeftStore = { files: continuedForked,
  by010: { rows: { parent: [answered(6, 'response-3', 3), answered(9, 'response-4', 4)], child: [answered(11, 'response-child', 5)] }, taken: {} },
  by020: { rows: { parent: [answered(6, 'response-3', 3), answered(9, 'response-4', 4)],
    child: [counted(3, [1], use(1)), counted(5, [1, 2], use(2)), counted(7, [1, 2, 3], use(3)), counted(9, [1, 2, 3, 4], use(4)), answered(11, 'response-child', 5)] },
  taken: { parent: [2, 4] } } };

// Each file is on disk already. Only 0.2.0 leaves the mark of the files it has still to read again.
export async function plantLeftStore(store: Store, left: LeftStore, by: 'by010' | 'by020', targetOf: (name: string) => string): Promise<void> {
  for (const [name, lines] of Object.entries(left.files)) {
    const planted: WrongFile = { name, version, lines, wrongFrom: lines.length, right: left[by].rows[name] ?? [], wrong: [], readings: [], counted: [0, 0, 0] };
    await plantWrongStore(store, targetOf(name), planted);
    const offsets = lineOffsets(lines);
    for (const line of left[by].taken[name] ?? []) {
      store.database.run('UPDATE rawEvents SET becameRecord = 1 WHERE sourceFile = ? AND sourceOffset = ?', [hashValue(targetOf(name)), offsets[line]!]);
    }
  }
  store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('codexBusyLogs', '0')");
  if (by === 'by020') store.database.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('codexFilesToReadAgain', '[]')");
}
