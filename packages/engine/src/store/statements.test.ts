import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import BetterSqlite3 from 'better-sqlite3';
import { withTempFolder } from '../test-helpers.js';
import { openDatabase, type Database } from './database.js';

// Hygiene: the native driver's kept statements. The count is of the statements the driver was asked to prepare.
async function withDatabase(work: (database: Database, prepared: string[]) => Promise<void> | void): Promise<void> {
  await withTempFolder(async (root) => {
    const database = await openDatabase({ file: path.join(root, 'kept.sqlite'), readonly: false, forceWasm: false });
    const prepared: string[] = [];
    const prepare = BetterSqlite3.prototype.prepare;
    BetterSqlite3.prototype.prepare = function counted(this: BetterSqlite3.Database, sql: string) {
      prepared.push(sql);
      return prepare.call(this, sql);
    } as typeof prepare;
    try {
      database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
      await work(database, prepared);
    } finally {
      BetterSqlite3.prototype.prepare = prepare;
      await database.close();
    }
  });
}
const add = 'INSERT INTO items(id, name) VALUES (?, ?)';
const every = 'SELECT * FROM items ORDER BY id';

test('one statement is prepared for each SQL text, across transactions', async () => {
  await withDatabase((database, prepared) => {
    for (let id = 0; id < 50; id += 1) {
      database.exec('BEGIN');
      database.run(add, [id, `name-${id}`]);
      database.exec(id % 2 === 0 ? 'COMMIT' : 'ROLLBACK');
      assert.equal(database.all(every).length, Math.floor(id / 2) + 1);
    }
    assert.deepEqual(prepared, [add, every]);
  });
});

test('a changed table is read with its new columns', async () => {
  await withDatabase((database) => {
    database.run(add, [1, 'one']);
    assert.deepEqual({ ...database.get(every) }, { id: 1, name: 'one' });
    database.exec("ALTER TABLE items ADD COLUMN kind TEXT DEFAULT 'plain'");
    assert.deepEqual({ ...database.get(every) }, { id: 1, name: 'one', kind: 'plain' });
  });
});

test('a statement that threw can be used again', async () => {
  await withDatabase((database, prepared) => {
    database.run(add, [1, 'one']);
    assert.throws(() => database.run(add, [1, 'again']), /UNIQUE/);
    assert.throws(() => database.run(add, [2, null]), /NOT NULL/);
    assert.throws(() => database.run(add, [2]), /parameter/);
    assert.equal(database.run(add, [2, 'two']).changes, 1);
    assert.deepEqual(prepared, [add]);
  });
});

test('the same SQL can be read and iterated while an iteration of it is open', async () => {
  await withDatabase((database) => {
    for (const id of [1, 2, 3]) database.run(add, [id, `name-${id}`]);
    const seen: number[] = [];
    for (const row of database.iterate<{ id: number }>(every)) {
      seen.push(row.id, database.all(every).length, [...database.iterate(every)].length);
    }
    assert.deepEqual(seen, [1, 3, 3, 2, 3, 3, 3, 3, 3]);
  });
});

test('only so many statements are kept, and one that was dropped is prepared again', async () => {
  await withDatabase((database, prepared) => {
    const made = (index: number): string => `SELECT ${index} AS value`;
    for (let index = 0; index < 200; index += 1) assert.deepEqual({ ...database.get(made(index)) }, { value: index });
    assert.equal(prepared.length, 200);
    for (let index = 199; index >= 136; index -= 1) database.get(made(index));
    assert.equal(prepared.length, 200);
    assert.deepEqual({ ...database.get(made(0)) }, { value: 0 });
    assert.equal(prepared.length, 201);
  });
});
