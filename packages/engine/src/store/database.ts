import { closeSync, constants as fsConstants, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { access, readFile, stat } from 'node:fs/promises';
import { createRequire as nodeCreateRequire } from 'node:module';
import type BetterSqlite3 from 'better-sqlite3';
import type { Database as SqlJsDatabase, SqlJsStatic } from 'sql.js';

export type SqlValue = string | number | bigint | null;

export const WASM_STORE_MAX_BYTES = 64 * 1024 * 1024;

export class WasmStoreTooLargeError extends Error {
  constructor() {
    super('The WASM SQLite fallback cannot safely open stores larger than 64 MiB. Use the prebuilt SQLite driver or a store at most 64 MiB.');
    this.name = 'WasmStoreTooLargeError';
  }
}

export class WasmStoreWalError extends Error {
  constructor() {
    super('The WASM SQLite fallback cannot open a store with a non-empty WAL file. Use the prebuilt SQLite driver.');
    this.name = 'WasmStoreWalError';
  }
}

export interface Database {
  readonly driver: 'better-sqlite3' | 'sql.js';
  readonly loadReason: string;
  readonly wal: boolean;
  exec(sql: string): void;
  run(sql: string, params?: SqlValue[]): { changes: number };
  get<T extends object>(sql: string, params?: SqlValue[]): T | undefined;
  all<T extends object>(sql: string, params?: SqlValue[]): T[];
  iterate<T extends object>(sql: string, params?: SqlValue[]): IterableIterator<T>;
  close(): Promise<void>;
}

export interface OpenDatabaseOptions {
  file: string;
  readonly: boolean;
  forceWasm?: boolean;
  onPersist?: () => void;
  beforeWasmRename?: () => void;
}

interface NativeDriverDependencies {
  loadNative: () => Promise<{ default: typeof BetterSqlite3 }>;
}

const nativeDriverDependencies: NativeDriverDependencies = {
  loadNative: async () => import('better-sqlite3'),
};

class NativeDatabase implements Database {
  readonly driver = 'better-sqlite3' as const;
  readonly wal: boolean;
  private inTransaction = false;
  private dirty = false;

  constructor(
    private readonly database: BetterSqlite3.Database,
    readonly loadReason: string,
    readonlyMode: boolean,
    private readonly onPersist?: () => void,
  ) {
    this.wal = readonlyMode
      ? this.database.pragma('journal_mode', { simple: true }) === 'wal'
      : this.database.pragma('journal_mode = WAL', { simple: true }) === 'wal';
  }

  exec(sql: string): void {
    this.database.exec(sql);
    const command = sql.trim().toUpperCase();
    if (command === 'BEGIN') this.inTransaction = true;
    else if (command === 'COMMIT') {
      this.inTransaction = false;
      if (this.dirty) this.onPersist?.();
      this.dirty = false;
    } else if (command === 'ROLLBACK') {
      this.inTransaction = false;
      this.dirty = false;
    } else if (!this.database.readonly) {
      this.dirty = true;
      if (!this.inTransaction) {
        this.onPersist?.();
        this.dirty = false;
      }
    }
  }

  run(sql: string, params: SqlValue[] = []): { changes: number } {
    const result = this.database.prepare(sql).run(...params);
    this.dirty = true;
    if (!this.inTransaction) {
      this.onPersist?.();
      this.dirty = false;
    }
    return { changes: result.changes };
  }

  get<T extends object>(sql: string, params: SqlValue[] = []): T | undefined {
    return this.database.prepare(sql).get(...params) as T | undefined;
  }

  all<T extends object>(sql: string, params: SqlValue[] = []): T[] {
    return this.database.prepare(sql).all(...params) as T[];
  }

  *iterate<T extends object>(sql: string, params: SqlValue[] = []): IterableIterator<T> {
    for (const row of this.database.prepare(sql).iterate(...params)) yield row as T;
  }

  async close(): Promise<void> {
    if (this.database.open) this.database.close();
  }
}

class WasmDatabase implements Database {
  readonly driver = 'sql.js' as const;
  readonly wal = false;
  private inTransaction = false;
  private dirty = false;

  constructor(
    private readonly database: SqlJsDatabase,
    private readonly file: string,
    private readonly readonlyMode: boolean,
    readonly loadReason: string,
    private readonly onPersist?: () => void,
    private readonly beforeRename?: () => void,
  ) {}

  private persist(): void {
    if (!this.readonlyMode && this.dirty) {
      const temporary = path.join(path.dirname(this.file), `.${path.basename(this.file)}.aiplanaudit-${randomBytes(12).toString('hex')}.tmp`);
      let descriptor: number | undefined;
      try {
        descriptor = openSync(temporary, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
        writeFileSync(descriptor, this.database.export());
        fsyncSync(descriptor);
        closeSync(descriptor);
        descriptor = undefined;
        this.beforeRename?.();
        renameSync(temporary, this.file);
        if (process.platform !== 'win32') {
          const folder = openSync(path.dirname(this.file), fsConstants.O_RDONLY);
          try { fsyncSync(folder); } finally { closeSync(folder); }
        }
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
        try { unlinkSync(temporary); } catch { /* the primary persistence result wins */ }
      }
      this.dirty = false;
      this.onPersist?.();
    }
  }

  exec(sql: string): void {
    this.database.exec(sql);
    const command = sql.trim().toUpperCase();
    if (command === 'BEGIN') this.inTransaction = true;
    else if (command === 'COMMIT') {
      this.inTransaction = false;
      this.dirty = true;
      this.persist();
    } else if (command === 'ROLLBACK') {
      this.inTransaction = false;
      this.dirty = false;
    } else {
      this.dirty = true;
      if (!this.inTransaction) this.persist();
    }
  }

  run(sql: string, params: SqlValue[] = []): { changes: number } {
    this.database.run(sql, params as (string | number | null | Uint8Array)[]);
    const changes = this.database.getRowsModified();
    this.dirty = true;
    if (!this.inTransaction) this.persist();
    return { changes };
  }

  get<T extends object>(sql: string, params: SqlValue[] = []): T | undefined {
    return this.all<T>(sql, params)[0];
  }

  all<T extends object>(sql: string, params: SqlValue[] = []): T[] {
    const statement = this.database.prepare(sql);
    try {
      statement.bind(params as (string | number | null | Uint8Array)[]);
      const rows: T[] = [];
      while (statement.step()) rows.push(statement.getAsObject() as T);
      return rows;
    } finally {
      statement.free();
    }
  }

  *iterate<T extends object>(sql: string, params: SqlValue[] = []): IterableIterator<T> {
    const statement = this.database.prepare(sql);
    try {
      statement.bind(params as (string | number | null | Uint8Array)[]);
      while (statement.step()) yield statement.getAsObject() as T;
    } finally {
      statement.free();
    }
  }

  async close(): Promise<void> {
    this.persist();
    this.database.close();
  }
}

async function openWasm(options: OpenDatabaseOptions, reason: string): Promise<Database> {
  try {
    if ((await stat(`${options.file}-wal`)).size > 0) throw new WasmStoreWalError();
  } catch (error) {
    if (error instanceof WasmStoreWalError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    if ((await stat(options.file)).size > WASM_STORE_MAX_BYTES) throw new WasmStoreTooLargeError();
  } catch (error) {
    if (error instanceof WasmStoreTooLargeError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const module = await import('sql.js');
  const initSqlJs = module.default;
  const require = nodeCreateRequire(import.meta.url);
  const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
  const SQL = await initSqlJs({ locateFile: () => wasmPath }) as SqlJsStatic;
  let bytes: Uint8Array | undefined;
  try {
    bytes = new Uint8Array(await readFile(options.file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || options.readonly) throw error;
  }
  return new WasmDatabase(new SQL.Database(bytes), options.file, options.readonly, reason, options.onPersist, options.beforeWasmRename);
}

export async function openDatabase(options: OpenDatabaseOptions): Promise<Database> {
  const forced = options.forceWasm ?? process.env.AIPLANAUDIT_FORCE_WASM === '1';
  if (!forced) {
    try {
      const module = await import('better-sqlite3');
      const Native = module.default;
      const database = new Native(options.file, {
        readonly: options.readonly,
        fileMustExist: options.readonly,
      });
      return new NativeDatabase(database, 'prebuilt driver loaded', options.readonly, options.onPersist);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = `prebuilt unavailable${code ? ` (${code})` : ''}: ${(error as Error).message}`;
      return openWasm(options, reason);
    }
  }
  if (options.readonly) await access(options.file);
  return openWasm(options, 'forced by AIPLANAUDIT_FORCE_WASM=1');
}

export async function availableDriver(): Promise<{ driver: 'better-sqlite3' | 'sql.js'; reason: string; wal: boolean }> {
  if (process.env.AIPLANAUDIT_FORCE_WASM === '1') {
    await import('sql.js');
    return { driver: 'sql.js', reason: 'forced by AIPLANAUDIT_FORCE_WASM=1', wal: false };
  }
  try {
    await import('better-sqlite3');
    return { driver: 'better-sqlite3', reason: 'prebuilt driver loaded', wal: true };
  } catch (error) {
    await import('sql.js');
    const code = (error as NodeJS.ErrnoException).code;
    return { driver: 'sql.js', reason: `prebuilt unavailable${code ? ` (${code})` : ''}`, wal: false };
  }
}

export async function availableNativeDriver(
  dependencies: NativeDriverDependencies = nativeDriverDependencies,
): Promise<{ driver: 'better-sqlite3' | 'sql.js'; reason: string; wal: boolean }> {
  if (process.env.AIPLANAUDIT_FORCE_WASM === '1') {
    return { driver: 'sql.js', reason: 'forced by AIPLANAUDIT_FORCE_WASM=1', wal: false };
  }
  try {
    const module = await dependencies.loadNative();
    const database = new module.default(':memory:');
    database.close();
    return { driver: 'better-sqlite3', reason: 'prebuilt driver loaded', wal: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { driver: 'sql.js', reason: `prebuilt unavailable${code ? ` (${code})` : ''}`, wal: false };
  }
}
