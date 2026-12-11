// The SQLite driver, on Node's own node:sqlite (22.5+) - no native module, no
// build step. The import is computed so a browser bundle (the runtime is one
// bundle for both sides) never tries to resolve a Node builtin, and it happens
// lazily: a build or an edge deploy that never touches the database never
// loads it.

import type { DataDriver, ExecuteResult } from './types.js';
import { SerialQueue, normalizeParams } from './types.js';

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}

type DatabaseSyncCtor = new (file: string) => SqliteDatabase;

const UNAVAILABLE_HINT =
  'the SQLite driver needs node:sqlite, which ships with Node 22.5+ ' +
  '(run `node --version`); no native dependency is involved. ' +
  'Use the memory driver instead (ROSETACK_DB=:memory: or data.config.js `driver: "memory"`), ' +
  'or upgrade Node.';

async function loadDatabaseSync(): Promise<DatabaseSyncCtor> {
  // process.getBuiltinModule reaches a Node builtin with no `import()` in the
  // bundle - the runtime is bundled once for the browser too, and a dynamic
  // import there would survive into every inline client entry.
  try {
    const proc = typeof process !== 'undefined'
      ? (process as unknown as { getBuiltinModule?: (id: string) => unknown })
      : undefined;
    if (!proc?.getBuiltinModule) throw new Error('process.getBuiltinModule is not available (needs Node 22.3+)');
    const mod = proc.getBuiltinModule('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor } | undefined;
    if (!mod?.DatabaseSync) throw new Error('the module has no DatabaseSync export (needs Node 22.5+)');
    return mod.DatabaseSync;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`RoseTack data: ${UNAVAILABLE_HINT} (${detail})`);
  }
}

export class SqliteDriver implements DataDriver {
  readonly kind = 'sqlite' as const;
  private readonly db: SqliteDatabase;
  private readonly queue = new SerialQueue();
  private closed = false;

  private constructor(db: SqliteDatabase) {
    this.db = db;
  }

  /** Open (or create) a database file; ':memory:' is a private in-memory one. */
  static async open(file: string): Promise<SqliteDriver> {
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(file);
    try { db.exec('PRAGMA foreign_keys = ON'); } catch { /* an old SQLite without the pragma still runs */ }
    return new SqliteDriver(db);
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<ExecuteResult> {
    return this.queue.run(() => this.rawExecute(sql, normalizeParams(params)));
  }

  async query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    const rows = await this.queue.run(() => this.rawQuery(sql, normalizeParams(params)));
    return rows as T[];
  }

  async transaction<T>(fn: (tx: DataDriver) => T | Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      const tx = this.scoped();
      try {
        const out = await fn(tx);
        this.db.exec('COMMIT');
        return out;
      } catch (err) {
        try { this.db.exec('ROLLBACK'); } catch { /* the engine may already have rolled back */ }
        throw err;
      }
    });
  }

  async close(): Promise<void> {
    await this.queue.run(() => {
      if (this.closed) return;
      this.closed = true;
      this.db.close();
    });
  }

  /** The handle a transaction callback gets: same connection, no queue (the
   *  transaction already owns it), no second BEGIN. */
  private scoped(): DataDriver {
    return {
      kind: 'sqlite',
      execute: async (sql, params) => this.rawExecute(sql, normalizeParams(params)),
      query: async <T>(sql: string, params?: readonly unknown[]): Promise<T[]> => this.rawQuery(sql, normalizeParams(params)) as T[],
      transaction: async () => { throw new Error('data: nested transactions are not supported'); },
      close: async () => {},
    };
  }

  private rawExecute(sql: string, params: unknown[]): ExecuteResult {
    // A parameterless multi-statement string is a migration body or setup
    // script: node:sqlite's exec runs it whole. Everything else is one
    // prepared statement with bound values.
    if (params.length === 0 && /;\s*[^;\s]/.test(sql)) {
      this.db.exec(sql);
      return { changes: 0, lastInsertRowid: null };
    }
    const info = this.db.prepare(sql).run(...params);
    return {
      changes: Number(info.changes ?? 0),
      lastInsertRowid: info.lastInsertRowid === undefined ? null : info.lastInsertRowid,
    };
  }

  private rawQuery(sql: string, params: unknown[]): unknown[] {
    return this.db.prepare(sql).all(...params);
  }
}
