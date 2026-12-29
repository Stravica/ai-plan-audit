import { recordContent, type Store, type StoreRecord } from '../../store/index.js';
import { asObject, codexRecord, iso, usageFigures, type CodexFileState, type CodexTiers, type RunningTotalLine } from './schema.js';
import { filesOfTwoContents, parseEnvelope, sessionLinesOf, storedUsage } from './stored.js';

// The one rule for running totals, used by the scan, by the re-parse and by the repair of stores that earlier versions
// scanned. A running total that can be a row is one, unless a line K covers it: K has the same figures, in the same
// session, in the same file or in one that is a copy, and a stored response stands for K. A row that several files hold
// stands at its earliest line. Everything here is read from stored events, so a file that is gone still counts. A file's
// lines are those of its last content: what an earlier content left makes no row, moves none and covers nothing.

// ------------------------------------------------------------------------------------------------------ The one row of an id

// Told of each running total's row that is added, and of each one that is moved or removed as it was, so that a scan can
// say what it changed. Meeting names two files that hold a line of one row. Freed holds the ids of the rows that a response
// took the place of, by the total: only a log line spells an id, and another file's line can take the row over. Left holds,
// by the total too, the ids of the rows whose line went with an earlier content of its file.
export interface TotalChanges {
  readonly freed: Map<string, string>;
  readonly left: Map<string, string[]>;
  adding(id: string): void; moving(row: StoreRecord): void; removing(row: StoreRecord): void; meeting(one: string, other: string): void;
}

type Place = Pick<StoreRecord, 'at' | 'sourceFile' | 'sourceOffset'>;

const order = (left: Place, right: Place): number => left.at < right.at ? -1 : left.at > right.at ? 1
  : left.sourceOffset - right.sourceOffset || (left.sourceFile < right.sourceFile ? -1 : left.sourceFile > right.sourceFile ? 1 : 0);

const samePlace = (left: Place, right: Place): boolean => left.sourceFile === right.sourceFile && left.sourceOffset === right.sourceOffset;

const sameFigures = (left: StoreRecord, right: StoreRecord): boolean => left.inputTokens === right.inputTokens && left.outputTokens === right.outputTokens
  && left.cacheReadTokens === right.cacheReadTokens && left.cacheWrite5mTokens === right.cacheWrite5mTokens;

const rowOf = (store: Store, id: string): StoreRecord | undefined => store.database.get<StoreRecord>('SELECT * FROM records WHERE id = ?', [id]);

// The lines of one total, in every file: its session, its five figures and which use of them it is.
const totalKey = (line: RunningTotalLine): string =>
  `${line.context.sessionId}|${line.figures}${line.key.includes(':') ? line.key.slice(line.key.indexOf(':')) : ''}`;

const totalPrefix = (sessionId: string | null): string => `codex:delta:${sessionId}:`;

export const totalRecordId = (line: RunningTotalLine): string => totalPrefix(line.context.sessionId) + line.key;

// The total of a row by the stored line it stands on, or undefined where that line is no longer stored: another content of
// the file can have another line at its place.
function totalOf(store: Store, row: StoreRecord): string | undefined {
  const event = store.database.get<{ envelope: string }>("SELECT envelope FROM rawEvents WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset = ?",
    [row.sourceFile, row.sourceOffset]);
  const envelope = event && parseEnvelope(event.envelope);
  const total = asObject(envelope?.totalUsage);
  if (!total || iso(envelope?.timestamp) !== row.at) return undefined;
  const use = row.id.indexOf(':', totalPrefix(row.sessionId).length);
  return `${row.sessionId}|${usageFigures(total)}${use < 0 ? '' : row.id.slice(use)}`;
}

// Takes the stored events of a file's earlier content out, before the lines of the one just read are stored: all but the
// ones that this read has written already. The rows stay, and a line of the new content or of another file can take them over.
export function forgetContent(store: Store, sourceFile: string, before: number, changes: TotalChanges): void {
  for (const session of sessionLinesOf(store, sourceFile).sessions) {
    for (const row of store.database.all<StoreRecord>(`SELECT * FROM records WHERE sessionId = ? AND vendor = 'codex' AND sourceFile = ?
      AND machineId = ? AND id LIKE 'codex:delta:%'`, [session, sourceFile, store.machineId])) {
      const total = totalOf(store, row);
      if (total !== undefined) changes.left.set(total, [...changes.left.get(total) ?? [], row.id]);
    }
  }
  store.database.run("DELETE FROM rawEvents WHERE vendor = 'codex' AND sourceFile = ? AND rowid <= ?", [sourceFile, before]);
}

function moveRow(store: Store, row: StoreRecord, record: StoreRecord, changes: TotalChanges): void {
  changes.moving(row);
  store.removeRecord(row.id);
  store.upsertRecord(record);
}

// Writes the row of a running total, or gives it to this line where the line is the earlier one or the row's own is gone.
// Another machine's row is written as any other row is.
export function placeTotal(store: Store, record: StoreRecord, changes: TotalChanges): 'added' | 'moved' | 'kept' {
  const row = rowOf(store, record.id);
  if (!row) { changes.adding(record.id); store.upsertRecord(record); return 'added'; }
  if (row.machineId !== store.machineId || samePlace(row, record)) {
    if (store.upsertRecord(record) === 'updated') changes.moving(row);
    return 'kept';
  }
  if (row.sourceFile !== record.sourceFile) changes.meeting(row.sourceFile, record.sourceFile);
  if (order(record, row) >= 0 && totalOf(store, row) !== undefined) return 'kept';
  moveRow(store, row, record, changes);
  return 'moved';
}

// One response can be logged on two lines, a running total and then a per-response record. The record counts the response,
// so this file's row for the total goes. A copy of the file can hold the row instead: settleTotals takes that one out.
export function removeCountedTotal(store: Store, sourceFile: string, line: RunningTotalLine, changes: TotalChanges): void {
  const row = rowOf(store, totalRecordId(line));
  if (row?.machineId === store.machineId && row.sourceFile === sourceFile) {
    changes.removing(row);
    changes.freed.set(totalKey(line), row.id);
    store.removeRecord(row.id);
    store.markNotRecord({ vendor: 'codex', sourceFile, sourceOffset: row.sourceOffset });
  }
  store.markNotRecord({ vendor: 'codex', sourceFile, sourceOffset: line.offset });
}

// Whether a row says something else than before. The same line in another copy of its file is no change: a file that was
// moved holds every line as it was.
export function totalChanged(before: StoreRecord, now: StoreRecord): boolean {
  const sameLine = before.at === now.at && before.sourceOffset === now.sourceOffset;
  return recordContent(before) !== recordContent(sameLine ? { ...now, sourceFile: before.sourceFile } : now);
}

// ------------------------------------------------------------------------------------------- Which files can be copies

export interface SessionFile {
  // The time of its first session line.
  at: string | null;
  // It has a second session line, or names the thread it was forked from.
  fork: boolean;
  // It holds a running total that can be a row; true too where that is not known yet.
  open: boolean;
  // The sessions its session lines name.
  sessions: readonly string[];
}

export const sessionFileOf = (state: CodexFileState): SessionFile =>
  ({ at: state.firstSessionAt ?? null, fork: state.forked || state.sessionLines > 1, open: state.rowTotals > 0, sessions: state.sessions });

const share = (left: readonly string[], right: readonly string[]): boolean => left.some((session) => right.includes(session));

// One of the two is a copy of the other. Two independent sub-agents of one session are not.
const copies = (left: SessionFile, right: SessionFile): boolean => left.fork || right.fork || (left.at !== null && left.at === right.at);

// The mark of the one repair of stored totals, which every store gets once. It holds the files that are copies or have
// one, so that a scan looks at another file only where a copy is possible. Two files that are no copies and hold a line of
// one row are on it too: the row is the other one's again where a response takes the place of one file's total.
const COPIES_KEY = 'codexSessionCopies';

export class SessionCopies {
  readonly files = new Map<string, SessionFile>();
  private readonly bySession = new Map<string, Set<string>>();
  private saved: string | undefined;

  static stored(store: Store): SessionCopies | undefined {
    const saved = store.database.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [COPIES_KEY])?.value;
    if (saved === undefined) return undefined;
    const list = new SessionCopies();
    list.saved = saved;
    for (const [file, at, fork, open, ...sessions] of JSON.parse(saved) as Array<[string, string | null, number, number, ...string[]]>) {
      list.put(file, { at, fork: fork === 1, open: open === 1, sessions });
    }
    return list;
  }

  // The list for a whole store, from the files a scan has just read and from the stored events of every other one. A file of
  // two contents is on it without a session: nothing says which events are the last one's, so its rows stay and it covers nothing.
  static ofStore(store: Store, read: ReadonlyMap<string, SessionFile> = new Map()): SessionCopies {
    const list = new SessionCopies();
    const mixed = new Set(filesOfTwoContents(store));
    const files = new Map<string, SessionFile>();
    // How many files of a session this scan has not read: of the ones it has read, it knows which hold a line of one row.
    const sizes = new Map<string, number>();
    const named = new Map<string, { fork: boolean; times: Map<string | null, number> }>();
    for (const { sourceFile } of store.database.all<{ sourceFile: string }>("SELECT DISTINCT sourceFile FROM rawEvents WHERE vendor = 'codex' ORDER BY sourceFile")) {
      if (mixed.has(sourceFile)) { list.put(sourceFile, { at: null, fork: false, open: false, sessions: [] }); continue; }
      const file = read.get(sourceFile) ?? { ...sessionFileOf(sessionLinesOf(store, sourceFile)), open: true };
      files.set(sourceFile, file);
      for (const session of file.sessions) {
        const group = named.get(session) ?? { fork: false, times: new Map<string | null, number>() };
        group.fork ||= file.fork;
        group.times.set(file.at, (group.times.get(file.at) ?? 0) + 1);
        named.set(session, group);
        if (!read.has(sourceFile)) sizes.set(session, (sizes.get(session) ?? 0) + 1);
      }
    }
    const sharers: Array<[string, SessionFile]> = [];
    for (const [sourceFile, file] of files) {
      if (file.fork || file.sessions.some((session) => {
        const group = named.get(session);
        return group !== undefined && (group.fork || (file.at !== null && (group.times.get(file.at) ?? 0) > 1));
      })) list.put(sourceFile, file);
      // Every file of a session with a fork is on the list by now. In another one, a copy can share a row with a file that is none.
      if (file.open && !read.has(sourceFile) && file.sessions.some((session) => !named.get(session)?.fork && (sizes.get(session) ?? 0) > 1)) sharers.push([sourceFile, file]);
    }
    list.takeSharers(store, sharers);
    return list;
  }

  // Takes in the files that hold a line of one row, copies or not, as an earlier version or a scan that was stopped left them.
  private takeSharers(store: Store, files: Array<[string, SessionFile]>): void {
    const first = new Map<string, [string, SessionFile]>();
    for (const entry of files) {
      for (const key of candidatesOf(store, entry[0], new Map()).found.keys()) {
        const other = first.get(key);
        if (!other) { first.set(key, entry); continue; }
        if (other[0] === entry[0]) continue;
        this.put(...other);
        this.put(...entry);
      }
    }
  }

  // Takes the mark away while rows change. A scan that ends before it has applied the rule leaves none, and the next one
  // applies the rule to the whole store.
  open(store: Store): void {
    if (this.saved === undefined) return;
    store.database.run('DELETE FROM meta WHERE key = ?', [COPIES_KEY]);
    this.saved = undefined;
  }

  save(store: Store): void {
    const value = JSON.stringify([...this.files].map(([name, { at, fork, open, sessions }]) => [name, at, Number(fork), Number(open), ...sessions]));
    if (value !== this.saved) store.database.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [COPIES_KEY, value]);
    this.saved = value;
  }

  // Takes in a file as a scan has just read it, with the files that held rows of its sessions before it was read. A file
  // that is no copy and has none is left out.
  add(store: Store, sourceFile: string, file: SessionFile, holders: Iterable<string>): void {
    let listed = file.fork || this.files.has(sourceFile);
    for (const other of [...file.sessions.flatMap((session) => [...this.bySession.get(session) ?? []]), ...holders]) {
      if (other === sourceFile) continue;
      const known = this.files.get(other);
      // A file with a second session line is on the list already, so of any other file the first one says all.
      const mate = known ?? { ...sessionFileOf(sessionLinesOf(store, other, true)), open: true };
      if (!share(mate.sessions, file.sessions) || !copies(mate, file)) continue;
      if (!known) this.put(other, mate);
      listed = true;
    }
    if (listed) this.put(sourceFile, file);
  }

  // Takes in files that hold a line of one row, whether they are copies or not.
  include(store: Store, sourceFiles: Iterable<string>, read: ReadonlyMap<string, SessionFile> = new Map()): void {
    for (const name of sourceFiles) {
      if (!this.files.has(name)) this.put(name, read.get(name) ?? { ...sessionFileOf(sessionLinesOf(store, name)), open: true });
    }
  }

  // The files of the sessions that these files name, and of the sessions that those name, and so on.
  families(sourceFiles: Iterable<string>): string[][] {
    const seen = new Set<string>();
    const found: string[][] = [];
    for (const start of sourceFiles) {
      if (seen.has(start) || !this.files.has(start)) continue;
      const family = [start];
      seen.add(start);
      for (const name of family) {
        for (const session of this.files.get(name)?.sessions ?? []) {
          for (const other of this.bySession.get(session) ?? []) if (!seen.has(other)) { seen.add(other); family.push(other); }
        }
      }
      found.push(family.sort());
    }
    return found;
  }

  private put(sourceFile: string, file: SessionFile): void {
    for (const session of this.files.get(sourceFile)?.sessions ?? []) this.bySession.get(session)?.delete(sourceFile);
    this.files.set(sourceFile, file);
    for (const session of file.sessions) this.bySession.set(session, (this.bySession.get(session) ?? new Set()).add(sourceFile));
  }
}

// The files that hold rows of these sessions, asked before a new file of theirs is read and can take rows over.
export function filesWithRowsOf(store: Store, sessions: Iterable<string>): Set<string> {
  return new Set([...sessions].flatMap((session) => store.database.all<{ sourceFile: string }>(
    "SELECT DISTINCT sourceFile FROM records WHERE sessionId = ? AND vendor = 'codex'", [session]).map((row) => row.sourceFile)));
}

// ------------------------------------------------------------------------------------------------------------ The rule

// A line as the rule reads it: its running figures, those of the total before it, and the sessions named before it.
interface TotalLine { sourceFile: string; figures: string; previous: string | undefined; sessions: readonly string[] }
// A total that can be a row. The record has the id of the line's own figures; the id its row has can be spelt another way.
interface Candidate extends TotalLine { record: StoreRecord; marked: boolean; taken: RunningTotalLine }
// A total that a response stands for. Repeats: its figures also stand before its own file's first response.
interface Cover extends TotalLine { repeats: boolean }

const covers = (cover: Cover, line: TotalLine, files: ReadonlyMap<string, SessionFile>): boolean => {
  if (!share(cover.sessions, line.sessions)) return false;
  if (cover.previous !== undefined && line.previous !== undefined ? cover.previous !== line.previous : cover.repeats) return false;
  if (cover.sourceFile === line.sourceFile) return true;
  const [left, right] = [files.get(cover.sourceFile), files.get(line.sourceFile)];
  return left !== undefined && right !== undefined && copies(left, right);
};

// The totals of a file that can be rows, by session, five figures and which use of them it is: the lines of one total.
// Open says whether one is left beside the total that the file's own first response takes the place of. Returns says whether
// one of its totals comes back after another one.
function candidatesOf(store: Store, sourceFile: string, tiers: CodexTiers): { found: Map<string, Candidate[]>; open: boolean; returns: boolean } {
  const found = new Map<string, Candidate[]>();
  let open = false;
  let returns = false;
  const put = (taken: RunningTotalLine, figures: string, previous: string | undefined, sessions: readonly string[], marked: boolean): void => {
    const record = codexRecord(taken.usage, { timestamp: taken.timestamp }, { ...taken.context, machineId: store.machineId, sourceFile, sourceOffset: taken.offset }, taken.key);
    if (!record) return;
    const key = totalKey(taken);
    const line = { sourceFile, figures, previous, sessions, record, marked, taken };
    const lines = found.get(key);
    if (lines) lines.push(line); else found.set(key, [line]);
  };
  let latest: { figures: string; previous: string | undefined; sessions: readonly string[]; marked: boolean } | undefined;
  for (const { line, state, response, total } of storedUsage(store, sourceFile, tiers)) {
    open = state.rowTotals > 0;
    if (response?.missed && latest) put(response.missed, latest.figures, latest.previous, latest.sessions, latest.marked);
    if (!total) continue;
    returns ||= total.taken.key.includes(':');
    latest = { figures: total.figures, previous: total.previous, sessions: state.sessions, marked: line.becameRecord === 1 };
    if (total.taken.row) put(total.taken, latest.figures, latest.previous, latest.sessions, latest.marked);
  }
  return { found, open, returns };
}

function coversOf(store: Store, sourceFile: string, wanted: ReadonlySet<string>, found: Map<string, Cover[]>): void {
  const responses = new Set<string>();
  const before = new Set<string>();
  const waiting: Array<{ cover: Cover; last: string | undefined; line: RunningTotalLine }> = [];
  const put = (cover: Cover): void => { const same = found.get(cover.figures); if (same) same.push(cover); else found.set(cover.figures, [cover]); };
  // The last total before the first stored response, which that response can stand for.
  let latest: Cover | undefined;
  for (const { state, response, total, envelope } of storedUsage(store, sourceFile)) {
    if (response) {
      if (response.replaced && latest) put(latest);
      if (iso(envelope.timestamp) !== undefined) responses.add(usageFigures(response.usage));
    }
    latest = total && !state.hasPerResponse ? undefined : latest;
    if (!total || !wanted.has(total.figures)) continue;
    const cover = { sourceFile, figures: total.figures, previous: total.previous, sessions: state.sessions, repeats: before.has(total.figures) };
    if (state.hasPerResponse) waiting.push({ cover, last: total.taken.last && usageFigures(total.taken.last), line: total.taken });
    else { latest = cover; before.add(total.figures); }
  }
  for (const { cover, last, line } of waiting) {
    // A total whose own response line is damaged is a row, and stands for nothing else.
    if (!line.damaged && (last === undefined || /^0(?:\/0)*$/.test(last) || responses.has(last))) put(cover);
  }
}

// Applies the rule to every session that the files named belong to: a covered total's row goes, and a row that stays
// stands at its earliest line. Read: the files whose stored lines a scan has just found to be the log's.
export function settleTotals(store: Store, list: SessionCopies, sourceFiles: Iterable<string>, tiers: CodexTiers, changes: TotalChanges,
  read: ReadonlyMap<string, SessionFile> = new Map()): void {
  for (const family of list.families(sourceFiles)) settleFamily(store, list.files, family, tiers, changes, read);
}

function settleFamily(store: Store, files: ReadonlyMap<string, SessionFile>, family: string[], tiers: CodexTiers, changes: TotalChanges, read: ReadonlyMap<string, SessionFile>): void {
  const lines = new Map<string, Candidate[]>();
  const open: SessionFile[] = [];
  // A total comes back after a restart, or where an earlier version read a log on that was rewritten in place and longer: the
  // store then holds the first content with the end of the last one after it. Until the file is read, nothing tells the two
  // apart, so no line of it gets a row that no scan took from it, or gives a row other figures.
  const untold = new Set<string>();
  for (const name of family) {
    const file = files.get(name);
    if (!file?.open) continue;
    const own = candidatesOf(store, name, tiers);
    file.open = own.open;
    if (own.returns && !read.has(name)) untold.add(name);
    if (own.found.size > 0) open.push(file);
    for (const [key, same] of own.found) {
      const others = lines.get(key);
      if (others) others.push(...same); else lines.set(key, same);
    }
  }
  if (lines.size === 0) return;
  const wanted = new Set([...lines.values()].flat().map((line) => line.figures));
  const found = new Map<string, Cover[]>();
  for (const name of family) {
    const file = files.get(name);
    if (file && open.some((other) => other === file || (copies(other, file) && share(other.sessions, file.sessions)))) coversOf(store, name, wanted, found);
  }
  // Every machine's rows, so that another machine's row is seen, and left as it is.
  const rows = new Map<string, StoreRecord>();
  for (const session of new Set([...lines.values()].flat().map((line) => line.record.sessionId))) {
    for (const row of store.database.iterate<StoreRecord>("SELECT * FROM records WHERE sessionId = ? AND vendor = 'codex' AND id LIKE 'codex:delta:%'", [session])) {
      rows.set(placeKey(row), row);
    }
  }
  // The totals that have a row at a line outside this family, asked only where a row would be written.
  let elsewhere: Set<string | undefined> | undefined;
  const hasRow = (key: string): boolean => (elsewhere ??= new Set([...rows.values()].filter((row) => !files.get(row.sourceFile)?.sessions.length)
    .map((row) => totalOf(store, row)))).has(key);
  const keyAt = new Map(changes.left.size > 0 ? [...lines].flatMap(([key, same]) => same.map((line) => [placeKey(line.record), key] as const)) : []);
  for (const [key, same] of lines) settleTotal(store, key, same, hasRow, untold, (line) => !line.taken.damaged && (found.get(line.figures) ?? []).some((cover) => covers(cover, line, files)), rows, keyAt, changes);
}

// The time is in it: a row that stays from an earlier content of a file can have another line at its place now.
const placeKey = (row: Place): string => `${row.sourceFile}:${row.sourceOffset}:${row.at}`;

function settleTotal(store: Store, key: string, lines: Candidate[], hasRow: (key: string) => boolean, untold: ReadonlySet<string>, isCovered: (line: Candidate) => boolean, rows: ReadonlyMap<string, StoreRecord>, keyAt: ReadonlyMap<string, string>, changes: TotalChanges): void {
  const free: Candidate[] = [];
  for (const line of lines) {
    if (!isCovered(line)) free.push(line);
    else if (line.marked) store.markNotRecord({ vendor: 'codex', sourceFile: line.record.sourceFile, sourceOffset: line.record.sourceOffset });
  }
  const held = lines.flatMap(({ record }) => rows.get(placeKey(record)) ?? []);
  for (const id of changes.left.get(key) ?? []) {
    const row = held.some((other) => other.id === id) ? undefined : rowOf(store, id);
    // Where a log spells its totals in two ways, a total that comes back can have a plain id as well: its own line has it then.
    if (row && [undefined, key].includes(keyAt.get(placeKey(row)))) held.push(row);
  }
  held.sort((one, other) => one.id < other.id ? -1 : 1);
  if (held.some((row) => row.machineId !== store.machineId)) return;
  const first = free.sort((left, right) => order(left.record, right.record))[0];
  const target = first?.record;
  const kept = target && (held.find((row) => samePlace(row, target)) ?? held[0]);
  for (const row of held) {
    if (row === kept) continue;
    changes.removing(row);
    store.removeRecord(row.id);
  }
  if (!first || !target) return;
  if (kept && samePlace(kept, target)) return;
  const isUntold = untold.has(first.sourceFile);
  if (kept && isUntold && !sameFigures(kept, target)) return;
  // A line whose row went to another file's line, which turned out to be covered, takes it back, with the id it had. A line
  // that never had a row gets none here: its events do not prove the id that its file would give it.
  const freed = changes.freed.get(key);
  const id = freed ?? target.id;
  if (!kept && (!first.marked || rowOf(store, id) || (freed === undefined && (isUntold || hasRow(key))))) return;
  if (kept) {
    const tier = target.tier === 'standard' && (target.tierName ?? null) === null ? { tier: kept.tier, tierName: kept.tierName ?? null } : {};
    moveRow(store, kept, { ...target, ...tier, id: kept.id, readerVersion: kept.readerVersion }, changes);
  } else { changes.adding(id); store.upsertRecord({ ...target, id }); }
  if (!first.marked) store.database.run("UPDATE rawEvents SET becameRecord = 1 WHERE vendor = 'codex' AND sourceFile = ? AND sourceOffset = ?", [target.sourceFile, target.sourceOffset]);
}
