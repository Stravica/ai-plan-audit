// A Codex session log rewritten in place, as Codex's own command for moving old logs does it: the same path, no later a
// modified time, an ordinal on every line, and lines without usage left out. The file is shorter, and every line but the
// first stands at another offset. A log with few lines to leave out can come out longer, or as long as it was, and then a
// second writer below stands for the command. Beside them, made-up sessions to rewrite, and what 0.2.0 stored of a log before and
// after its rewrite, written as data; nothing here calls the reader. Every session, account and folder is made up.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import type { Store } from '../../../store/index.js';
import { forkMeta, leftForChild, leftForParent, opening, PARENT, plantReleasedStore, summed, total, turn } from './forks.js';
import { figures, fileText, lineOffsets, message, sessionMeta, tokenCount, totalId, turnContext, type LoggedLine, type StoredRow, type WrongFile } from './growth.js';

const cwd = '/synthetic/project-forks';
const model = 'gpt-6-sol';
const version = '0.155.0';

// ----------------------------------------------------------------------------------------------------------- The rewrite

const MESSAGES = 2;
const minuteOf = (line: LoggedLine): number => Number((line.event.timestamp as string).slice(14, 16));
const isMessage = (line: LoggedLine): boolean => line.event.type === 'response_item';

// A session as Codex first logs it, with two lines that carry no usage after each line: line n stands on line 3n.
export const withMessages = (lines: LoggedLine[]): LoggedLine[] =>
  lines.flatMap((line) => [line, ...Array.from({ length: MESSAGES }, () => message(minuteOf(line)))]);
export const lineBefore = (line: number): number => line * (1 + MESSAGES);

// The content after the rewrite: the lines with usage or state, each with its ordinal, and any new ones after them.
export const rewritten = (first: LoggedLine[], added: LoggedLine[] = []): LoggedLine[] =>
  [...first.filter((line) => !isMessage(line)), ...added].map(({ event, stored }, index) =>
    ({ event: { ...event, ordinal: index + 1 }, stored: { ...stored, ordinal: index + 1 } }));

export type RewriteTime = 'the same time' | 'an earlier time';
const WRITTEN = Date.parse('2026-11-14T11:00:00.000Z') / 1000;
const bytesOf = (file: string, lines: LoggedLine[]): Buffer | string => file.endsWith('.zst') ? zstdCompressSync(fileText(lines)) : fileText(lines);

// Writes a log, compressed where its name says so, with a modified time in whole seconds, which a rewrite can give again.
export async function writeLog(file: string, lines: LoggedLine[], seconds = WRITTEN): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytesOf(file, lines));
  await utimes(file, seconds, seconds);
}

// Rewrites a log that writeLog wrote, and checks that this is the rewrite described above. Lost: the last lines of the
// first content that the new one does not hold. Gives back the new content.
export async function rewriteLog(file: string, first: LoggedLine[], input: { time?: RewriteTime; added?: LoggedLine[]; lost?: number } = {}): Promise<LoggedLine[]> {
  const { time = 'the same time', added = [], lost = 0 } = input;
  assert.deepEqual(await readFile(file), Buffer.from(bytesOf(file, first)), 'set-up: the log does not hold its first content');
  const before = await stat(file);
  const source = lost > 0 ? first.slice(0, -lost) : first;
  const last = rewritten(source, added);
  await writeLog(file, last, before.mtimeMs / 1000 - (time === 'an earlier time' ? 3600 : 0));

  const after = await stat(file);
  assert.ok(fileText(last).length < fileText(first).length, 'set-up: the rewritten log is not shorter');
  if (file.endsWith('.zst')) assert.notEqual(after.size, before.size, 'set-up: the archive has its old size');
  else assert.ok(after.size < before.size, 'set-up: the rewritten file is not smaller');
  if (time === 'the same time') assert.equal(after.mtimeMs, before.mtimeMs, 'set-up: the modified time changed');
  else assert.ok(after.mtimeMs < before.mtimeMs, 'set-up: the modified time is not earlier');
  const offsets = lineOffsets(first);
  const old = source.flatMap((line, index) => isMessage(line) ? [] : [offsets[index]]);
  assert.deepEqual(lineOffsets(last).slice(0, old.length).flatMap((offset, index) => offset === old[index] ? [index] : []), [0],
    'set-up: a line after the first stands where it stood');
  return last;
}

// Where the end of the log as it stood falls in the content that takes its place.
export type OldEnd = 'inside a line' | 'at the start of a line' | 'at the end of the log';
export interface Longer {
  time?: 'the same time' | '60 seconds later';
  added?: LoggedLine[];
  // The length of the made-up field that makes each line longer. The stored envelope does not keep that field.
  filler: number;
  oldEnd: OldEnd;
  // How many running totals, and how many turn lines, begin at or past the old end.
  past: { totals: number; turns: number };
}

// Rewrites an uncompressed log in place so that it is longer than it was, or exactly as long where the old end is the end
// of the log, and checks that this is so. Standing: the content that is in the file, which may be a rewritten one. The
// first line takes the few bytes more that bring the old end to the place asked for. Gives back the new content.
export async function lengthenLog(file: string, standing: LoggedLine[], input: Longer): Promise<LoggedLine[]> {
  const { time = 'the same time', added = [], filler, oldEnd, past } = input;
  assert.equal(await readFile(file, 'utf8'), fileText(standing), 'set-up: the log does not hold the content named');
  const before = await stat(file);
  const lines = rewritten(standing, added);
  const filled = (more: number): LoggedLine[] => lines.map(({ event, stored }, index) =>
    ({ event: { ...event, filler: 'x'.repeat(filler + (index === 0 ? more : 0)) }, stored }));
  const ends = [...lineOffsets(filled(0)), Buffer.byteLength(fileText(filled(0)))];
  const nearest = oldEnd === 'at the end of the log' ? ends.at(-1)! : Math.max(...ends.filter((offset) => offset <= before.size));
  const more = oldEnd === 'inside a line' ? 0 : before.size - nearest;
  assert.ok(more >= 0, 'set-up: the filler is too long for the old size');
  const last = filled(more);
  await writeLog(file, last, before.mtimeMs / 1000 + (time === '60 seconds later' ? 60 : 0));

  const after = await stat(file);
  assert.equal(await readFile(file, 'utf8'), fileText(last), 'set-up: the log does not hold its new content');
  if (oldEnd === 'at the end of the log') assert.equal(after.size, before.size, 'set-up: the rewritten log has another size');
  else assert.ok(after.size > before.size, 'set-up: the rewritten log is not longer');
  assert.equal(after.mtimeMs - before.mtimeMs, time === '60 seconds later' ? 60_000 : 0, 'set-up: another modified time');
  const offsets = lineOffsets(last);
  if (oldEnd !== 'at the end of the log') {
    assert.equal(offsets.includes(before.size), oldEnd === 'at the start of a line', `set-up: the old end does not fall ${oldEnd}`);
  }
  const beyond = last.filter((_, index) => offsets[index]! >= before.size);
  assert.deepEqual({ totals: beyond.filter((line) => line.stored.totalUsage !== undefined).length,
    turns: beyond.filter((line) => line.event.type === 'turn_context').length }, past, 'set-up: other lines stand past the old end');
  return last;
}

// ---------------------------------------------------------------------------------------------------------- The sessions

// Turn n, by its running total alone, in minutes 2n - 1 and 2n where the case gives no other.
export const totalTurn = (index: number, at = 2 * index): LoggedLine[] => [turnContext(at - 1, model, cwd), total(at, index)];

// Six turns, and the session line a second time after the third. 0 session, 2, 4 and 6 totals 1 to 3, 7 session, 9, 11
// and 13 totals 4 to 6.
export const namedTwice = (): LoggedLine[] => [opening(PARENT)[0]!, ...[1, 2, 3].flatMap((index) => totalTurn(index)),
  sessionMeta(6, { session: PARENT, cwd, version }), ...[4, 5, 6].flatMap((index) => totalTurn(index))];
// The same six turns with one session line.
export const namedOnce = (): LoggedLine[] => [opening(PARENT)[0]!, ...[1, 2, 3, 4, 5, 6].flatMap((index) => totalTurn(index))];

// Six turns of a session whose only session line names the thread it was forked from.
export const FORKED = 'session-forked';
export const namesAFork = (): LoggedLine[] =>
  [forkMeta(0, { own: FORKED, session: FORKED, forkedFrom: PARENT }), ...[1, 2, 3, 4, 5, 6].flatMap((index) => totalTurn(index))];

// The totals start again after the third: 1, 2, 3, and then 1 and 2 again, in minutes 2, 4, 6, 8 and 10.
export const restarted = (sessionLines: 1 | 2): LoggedLine[] => [opening(PARENT)[0]!, ...[1, 2, 3].flatMap((index) => totalTurn(index)),
  ...(sessionLines === 2 ? [sessionMeta(6, { session: PARENT, cwd, version })] : []), ...totalTurn(1, 8), ...totalTurn(2, 10)];

// A session of up to 59 turns by their running totals alone, turn n in minute n, with the session line a second time after
// half of them. Turn n is 1,000 tokens in, of which 10n from the cache, and 40 + 11n out.
const manyTurn = (index: number): LoggedLine[] => {
  const upTo = Array.from({ length: index }, (_, place) => place + 1);
  const running = figures(1000 * index, upTo.reduce((sum, item) => sum + 10 * item, 0), 0, upTo.reduce((sum, item) => sum + 40 + 11 * item, 0), 0);
  return [turnContext(index, model, cwd), tokenCount(index, { total: running, last: figures(1000, 10 * index, 0, 40 + 11 * index, 0) })];
};
export const manyTurns = (count: number): LoggedLine[] => {
  const turns = Array.from({ length: count }, (_, index) => manyTurn(index + 1));
  return [opening(PARENT)[0]!, ...turns.slice(0, count / 2).flat(), sessionMeta(count / 2, { session: PARENT, cwd, version }), ...turns.slice(count / 2).flat()];
};

// ----------------------------------------------------------------------------------------------- What 0.2.0 stored of them

const LINES_OF_TOTALS = [2, 4, 6, 9, 11, 13];
const leftForNamedTwice: WrongFile = {
  name: 'lone', version, lines: namedTwice(), wrongFrom: namedTwice().length, wrong: [], readings: [], counted: [0, 0, 0],
  right: LINES_OF_TOTALS.map((line, index): StoredRow => ({ line, id: totalId(PARENT, summed(index + 1)), tokens: turn(index + 1), session: PARENT, cwd, model })),
};

// What a scan of 0.2.0 stored of the first content, and what the next one stored of the rewritten content.
export interface LeftTwice { first: WrongFile; last: WrongFile }
const atLines = (rows: StoredRow[], place: (line: number) => number): StoredRow[] => rows.map((row) => ({ ...row, line: place(row.line) }));
const leftTwice = (file: WrongFile): LeftTwice => {
  const first = withMessages(file.lines); const last = rewritten(first);
  return { first: { ...file, lines: first, wrongFrom: first.length, right: atLines(file.right, lineBefore), wrong: atLines(file.wrong, lineBefore) },
    last: { ...file, lines: last, wrongFrom: last.length } };
};
export const leftTwiceForLone = leftTwice(leftForNamedTwice);
export const leftTwiceForParent = leftTwice(leftForParent);
export const leftTwiceForChild = leftTwice(leftForChild);

// Writes what 0.2.0's scan of a rewritten log left, over what its scan of the first content did. The row of a running total
// stood at the earlier of its two places, which is the rewritten one; the row of a response stayed at its old offset.
export async function plantRewrittenStore(store: Store, files: Array<{ target: string; left: LeftTwice }>): Promise<void> {
  for (const { left } of files) {
    for (const { id } of [...left.last.right, ...left.last.wrong]) if (id.startsWith('codex:delta:')) store.removeRecord(id);
  }
  await plantReleasedStore(store, files.map(({ target, left }) => ({ target, file: left.last })));
}
