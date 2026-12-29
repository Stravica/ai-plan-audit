// Synthetic Codex session files for running totals that stand in more than one file: a session and its forks, and an old
// copy beside the grown file. Beside them, the store that 0.2.0 left for a session and its fork, written as data; nothing
// here calls the reader. Every session, account and folder is made up.
import type { Store } from '../../../store/index.js';
import {
  figures, minute, plantWrongStore, projectOf, responseId, sessionMeta, settings, tokenCount, totalId, turnContext, usageRecord,
  type Figures, type LoggedLine, type StoredRow, type WrongFile,
} from './growth.js';

export const PARENT = 'session-parent';
const cwd = '/synthetic/project-forks';
const model = 'gpt-6-sol';
const version = '0.155.0';

// Response 1 to 7: 1,000 tokens in, of which 100, 200 and so on from the cache, and 52, 54 and so on out.
export const turn = (index: number): Figures => figures(1000, 100 * index, 0, 50 + 2 * index, 0);
export const summed = (upTo: number): Figures => {
  const turns = Array.from({ length: upTo }, (_, index) => turn(index + 1));
  return figures(1000 * upTo, turns.reduce((sum, item) => sum + item.cached_input_tokens, 0), 0, turns.reduce((sum, item) => sum + item.output_tokens, 0), 0);
};

export const opening = (session: string, at = 0): LoggedLine[] => [sessionMeta(at, { session, cwd, version }), turnContext(at + 1, model, cwd)];
export const total = (at: number, index: number): LoggedLine => tokenCount(at, { total: summed(index), last: turn(index) });
export const response = (at: number, index: number, session = PARENT): LoggedLine => usageRecord(at, `response-${index}`, turn(index), session);

// Codex writes a response's record and then the total; older fixtures have the total first.
export type LineOrder = 'record first' | 'total first';
export const bothLines = (at: number, index: number, order: LineOrder): LoggedLine[] =>
  order === 'record first' ? [response(at, index), total(at, index)] : [total(at, index), response(at, index)];

// A fork's own session line: an id of its own beside the session it belongs to, and the thread it was forked from.
export const forkMeta = (at: number, input: { own: string; session: string; forkedFrom: string }): LoggedLine => ({
  event: { timestamp: minute(at), type: 'session_meta', payload: { session_id: input.session, id: input.own, forked_from_id: input.forkedFrom, cwd, cli_version: version } },
  stored: { type: 'session_meta', timestamp: minute(at), sessionId: input.session, cliVersion: version, forkedFromId: input.forkedFrom, projectKey: projectOf(cwd) },
});

const five = [1, 2, 3, 4, 5];
const ownTurn = (at: number, index: number, order: LineOrder): LoggedLine[] => [turnContext(at, model, cwd), ...bothLines(at + 1, index, order)];

// Lines 0 and 1 open the session; response n and its total stand on lines 2n and 2n + 1.
export const parentLines = (order: LineOrder = 'record first'): LoggedLine[] => [...opening(PARENT), ...five.flatMap((index) => bothLines(1 + index, index, order))];

// The older history mode. Lines 0 to 2 open the fork, 3 to 7 are the parent's five totals with new times, 8 and 9 begin its
// own turn, and its own response and total stand on lines 10 and 11.
export const childLines = (order: LineOrder = 'record first'): LoggedLine[] => [
  forkMeta(20, { own: 'thread-child', session: PARENT, forkedFrom: PARENT }), sessionMeta(20, { session: PARENT, cwd, version }), turnContext(20, model, cwd),
  ...five.map((index) => total(20, index)), settings(21, model, 'default'), ...ownTurn(22, 6, order)];

// A fork of that fork: its own session line on line 0, the child's file without its response record on lines 1 to 11, a
// settings line and a turn line, and its own response and total on lines 14 and 15.
export const grandchildLines = (): LoggedLine[] => [
  forkMeta(40, { own: 'thread-grandchild', session: PARENT, forkedFrom: 'thread-child' }), forkMeta(40, { own: 'thread-child', session: PARENT, forkedFrom: PARENT }),
  sessionMeta(40, { session: PARENT, cwd, version }), turnContext(40, model, cwd), ...five.map((index) => total(40, index)), settings(40, model, 'default'),
  turnContext(40, model, cwd), total(40, 6), settings(41, model, 'default'), ...ownTurn(42, 7, 'record first')];

// The newer history mode copies no totals: its own response and total stand on lines 2 and 3.
export const newerChildLines = (): LoggedLine[] => [forkMeta(20, { own: 'thread-child', session: PARENT, forkedFrom: PARENT }), ...ownTurn(22, 6, 'record first')];

// A person's own fork is a session of its own, and copies the records too.
export const personForkLines = (order: LineOrder): LoggedLine[] => [
  forkMeta(20, { own: 'session-person', session: 'session-person', forkedFrom: PARENT }), sessionMeta(20, { session: PARENT, cwd, version }), turnContext(20, model, cwd),
  ...five.flatMap((index) => bothLines(20, index, order)), ...ownTurn(22, 6, order)];

// A session continued after a Codex update: totals 1 to 3 on lines 2 to 4 before its first response record, which is
// response 3 on line 5; response 4 and its total stand on lines 6 and 7.
export const continuedLines = (): LoggedLine[] => [...opening(PARENT), total(2, 1), total(3, 2), total(4, 3), response(5, 3), ...bothLines(6, 4, 'record first')];

// Its fork: the four totals on lines 3 to 6, and its own response 5 and total on lines 9 and 10.
export const continuedForkLines = (): LoggedLine[] => [
  forkMeta(20, { own: 'thread-child', session: PARENT, forkedFrom: PARENT }), sessionMeta(20, { session: PARENT, cwd, version }), turnContext(20, model, cwd),
  ...[1, 2, 3, 4].map((index) => total(20, index)), settings(21, model, 'default'), ...ownTurn(22, 5, 'record first')];

// ------------------------------------------------------------------------------------------------ The store 0.2.0 left

const stored = (line: number, id: string, index: number): StoredRow => ({ line, id, tokens: turn(index), session: PARENT, cwd, model });
const asResponse = (line: number, index: number): StoredRow => stored(line, responseId(`response-${index}`), index);
const asTotal = (line: number, index: number): StoredRow => stored(line, totalId(PARENT, summed(index)), index);
const left = (name: string, lines: LoggedLine[], right: StoredRow[], wrong: StoredRow[] = []): WrongFile =>
  ({ name, version, lines, wrongFrom: lines.length, right, wrong, readings: [], counted: [0, 0, 0] });

export const leftForParent = left('a-parent', parentLines(), five.map((index) => asResponse(2 * index, index)));
// The five wrong rows are the parent's totals, counted again from the fork's copy.
export const leftForChild = left('b-child', childLines(), [asResponse(10, 6)], five.map((index) => asTotal(2 + index, index)));
export const leftForContinued = left('continued', continuedLines(), [asTotal(2, 1), asTotal(3, 2), asResponse(5, 3), asResponse(6, 4)]);

// Each file is on disk already. The two marks say that a scan of 0.2.0 looked at this store.
export async function plantReleasedStore(store: Store, files: Array<{ target: string; file: WrongFile }>): Promise<void> {
  for (const { target, file } of files) await plantWrongStore(store, target, file);
  for (const [key, value] of [['codexFilesToReadAgain', '[]'], ['codexBusyLogs', '0']] as const) {
    store.database.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [key, value]);
  }
}
