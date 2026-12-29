// Hygiene of an upgrade on a full disk: the sentence shows for the database's own error and for the system's, also where the
// rollback fails, and the store is as it was. Bound to no criterion.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { withTempFolder } from '../test-helpers.js';
import { openDatabase, type Database } from './database.js';
import { openStore, type OpenStoreOptions } from './index.js';
import { LATEST_SCHEMA_VERSION, migrate, StoreUpgradeDiskFullError } from './migrations.js';

const READINGS = 3_000;

// A store one version behind, with enough readings that the upgrade needs more pages.
async function makeOlder(folder: string, forceWasm: boolean): Promise<string> {
  const store = await openStore({ storeOverride: folder, forceWasm });
  await store.transaction(async () => {
    for (let index = 0; index < READINGS; index += 1) {
      store.insertQuotaObservation({ quotaObservationId: `reading-${index}`, vendor: 'codex', machineId: store.machineId, accountId: null, windowLabel: '5h', windowMinutes: 300,
        usedPercent: 1, resetsAt: null, observedAt: '2026-10-12T10:00:00.000Z', scope: 'all-models', source: 'rollout' });
    }
    store.database.run("UPDATE meta SET value = ? WHERE key = 'schemaVersion'", [String(LATEST_SCHEMA_VERSION - 1)]);
  });
  await store.close();
  return path.join(folder, 'store.db');
}

async function held(file: string, forceWasm: boolean): Promise<unknown> {
  const database = await openDatabase({ file, readonly: true, forceWasm });
  try {
    return ['meta', 'quotaObservations', 'records', 'sqlite_master'].map((table) => database.all(`SELECT * FROM ${table}`));
  } finally { await database.close(); }
}

const isFull = (error: unknown): boolean => {
  assert.ok(error instanceof StoreUpgradeDiskFullError, String(error));
  assert.match(error.message, /^Disk full: /);
  return true;
};

for (const forceWasm of [false, true]) {
  test(`an upgrade that the database finds no room for leaves the store as it was, on ${forceWasm ? 'the fallback driver' : 'the native driver'}`, async () => {
    await withTempFolder(async (root) => {
      const file = await makeOlder(path.join(root, 'store'), forceWasm);
      const [bytes, rows] = [await readFile(file), await held(file, forceWasm)];
      const database = await openDatabase({ file, readonly: false, forceWasm });
      const pages = Number(Object.values(database.get<Record<string, number>>('PRAGMA page_count')!)[0]);
      database.get(`PRAGMA max_page_count = ${pages + 2}`);
      assert.throws(() => migrate(database), isFull);
      await database.close();
      assert.deepEqual(await held(file, forceWasm), rows);
      assert.ok(bytes.equals(await readFile(file)));
    });
  });
}

const fullOnWrite = (): void => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };

for (const readonly of [false, true]) {
  test(`an upgrade that the system finds no room for leaves the store as it was, opened ${readonly ? 'to read' : 'to write'}`, async () => {
    await withTempFolder(async (root) => {
      const folder = path.join(root, 'store');
      const file = await makeOlder(folder, true);
      const bytes = await readFile(file);
      let writes = 0;
      const options: OpenStoreOptions = { storeOverride: folder, forceWasm: true, readonly, beforeWasmRename: () => { writes += 1; if (writes === 1) fullOnWrite(); } };
      await assert.rejects(openStore(options), isFull);
      // The room that came free since is not used to write the upgrade after all.
      assert.equal(writes, 1);
      assert.ok(bytes.equals(await readFile(file)));
    });
  });
}

test('the sentence shows where the rollback fails too, and another error stays as it is', async () => {
  await withTempFolder(async (root) => {
    const file = await makeOlder(path.join(root, 'store'), false);
    for (const [error, check] of [[Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }), isFull],
      [new Error('made up'), (thrown: unknown) => (thrown as Error).message === 'made up']] as const) {
      const real = await openDatabase({ file, readonly: false });
      const failing = new Proxy<Database>(real, { get: (target, name) => name === 'exec' ? (sql: string) => {
        if (sql === 'COMMIT') throw error;
        target.exec(sql);
        if (sql === 'ROLLBACK') throw new Error('cannot rollback - no transaction is active');
      } : (Reflect.get(target, name, target) as (...args: unknown[]) => unknown).bind(target) });
      assert.throws(() => migrate(failing), check);
      await real.close();
    }
  });
});

test('a new store on a full disk says what it says today', async () => {
  await withTempFolder(async (root) => {
    await assert.rejects(openStore({ storeOverride: path.join(root, 'new'), forceWasm: true, beforeWasmRename: fullOnWrite }),
      (error) => !(error instanceof StoreUpgradeDiskFullError));
  });
});
